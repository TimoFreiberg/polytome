import { afterEach, describe, expect, it, vi } from "vitest";
import { createDocumentBuffers, fileStateKey } from "./documentBuffers";
import {
  flushPendingDraftWrites,
  hasDraftWriteFailures,
  hasPendingDraftWrites,
  hydrateDraftRegistry,
  recordCommentDraftEdit,
  recordDraftEdit,
  recordInterviewDraftEdit,
  resetDraftRegistryForTest,
  type DraftNamespace,
} from "./drafts";
import {
  createQuitCoordinator,
  PersistenceQuitError,
  type ConfirmQuitOptions,
  type QuitPhase,
} from "./quitCoordinator";
import { RpcCallError } from "./transport";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("QuitCoordinator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("completes a clean quit through probing -> draining_persistence -> confirming -> completed", async () => {
    const buffers = createDocumentBuffers();
    const phases: QuitPhase[] = [];
    const ack = deferred<{ acknowledged: boolean; probe_gen: number }>();
    const confirm = deferred<void>();
    let capturedOpts: ConfirmQuitOptions | undefined;
    const flushPendingDraftWrites = vi.fn();
    const blurActiveElement = vi.fn();

    const quit = createQuitCoordinator({
      buffers,
      flushPendingDraftWrites,
      blurActiveElement,
      ackQuitProbe: vi.fn(() => ack.promise),
      confirmQuit: vi.fn((opts) => {
        capturedOpts = opts;
        phases.push(quit.phase());
        return confirm.promise;
      }),
    });

    expect(quit.phase()).toBe("idle");
    const req = quit.requestQuit(7);
    expect(quit.phase()).toBe("probing");

    ack.resolve({ acknowledged: true, probe_gen: 7 });
    await Promise.resolve();
    await Promise.resolve();

    expect(flushPendingDraftWrites).toHaveBeenCalledTimes(1);
    expect(blurActiveElement).toHaveBeenCalledTimes(1);
    expect(quit.phase()).toBe("draining_persistence");
    expect(quit.confirming()).toBe(true);
    expect(capturedOpts?.probeGen).toBe(7);

    capturedOpts?.onPersistenceDrained?.();
    expect(quit.phase()).toBe("confirming");
    expect(quit.confirming()).toBe(true);

    confirm.resolve();
    await req;

    expect(phases).toEqual(["draining_persistence"]);
    expect(quit.phase()).toBe("completed");
    expect(quit.confirming()).toBe(false);
    expect(quit.shouldPreventUnload()).toBe(false);
    quit.dispose();
  });

  it("rejects stale or unacknowledged probes and supersedes older in-flight probes", async () => {
    const buffers = createDocumentBuffers();
    const ack1 = deferred<{ acknowledged: boolean; probe_gen: number }>();
    const ack2 = deferred<{ acknowledged: boolean; probe_gen: number }>();
    const confirmQuit = vi.fn(async () => {});

    let callIdx = 0;
    const ackQuitProbe = vi.fn(() => {
      callIdx += 1;
      return callIdx === 1 ? ack1.promise : ack2.promise;
    });

    const quit = createQuitCoordinator({
      buffers,
      ackQuitProbe,
      confirmQuit,
    });

    const p1 = quit.requestQuit(1);
    const p2 = quit.requestQuit(2);

    // Older probe resolves first, but attempt 2 already superseded it.
    ack1.resolve({ acknowledged: true, probe_gen: 1 });
    await p1;
    expect(confirmQuit).not.toHaveBeenCalled();

    // Newer probe resolves and proceeds with probeGen 2.
    ack2.resolve({ acknowledged: true, probe_gen: 2 });
    await p2;
    expect(confirmQuit).toHaveBeenCalledTimes(1);
    expect(confirmQuit).toHaveBeenCalledWith(
      expect.objectContaining({ probeGen: 2 }),
    );
    expect(quit.activeProbeGen()).toBe(2);

    // Unacknowledged probe returns cleanly to idle without confirming.
    const quit2 = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: false, probe_gen: 9 }),
      confirmQuit: vi.fn(async () => {}),
    });
    await quit2.requestQuit(9);
    expect(quit2.phase()).toBe("idle");
    quit.dispose();
    quit2.dispose();
  });

  it("quits with zero popup when dirty buffers persist cleanly via hot exit", async () => {
    vi.useFakeTimers();
    const buffers = createDocumentBuffers({ recoveryDebounceMs: 300 });
    const persisted: Array<{ key: string; content: string | null }> = [];
    buffers.setRecoveryWriter(async (key, snap) => {
      persisted.push({ key, content: snap ? snap.content : null });
    });

    const key = fileStateKey("local:s1", "fs:notes.md");
    buffers.setFileBuffer(key, {
      content: "unsaved hot-exit content",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "notes.md",
    });

    const confirmQuit = vi.fn(async (opts?: ConfirmQuitOptions) => {
      await Promise.all(buffers.getPendingRecoveryWritePromises());
      opts?.onPersistenceDrained?.();
    });

    const quit = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 11 }),
      confirmQuit,
    });

    await quit.requestQuit(11);
    expect(persisted).toEqual([{ key, content: "unsaved hot-exit content" }]);
    expect(quit.promptOpen()).toBe(false);
    expect(quit.phase()).toBe("completed");
    expect(quit.shouldPreventUnload()).toBe(false);
    expect(confirmQuit).toHaveBeenCalledWith(
      expect.objectContaining({ probeGen: 11 }),
    );
    quit.dispose();
  });

  it("falls back to warning/save/discard modal only when recovery persistence fails", async () => {
    const buffers = createDocumentBuffers({ recoveryDebounceMs: 300 });
    let failRecovery = true;
    buffers.setRecoveryWriter(async () => {
      if (failRecovery) throw new Error("ENOSPC: disk full");
    });

    const key = fileStateKey("local:s1", "fs:notes.md");
    let failSave = true;
    buffers.setFileBuffer(key, {
      content: "edited",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "notes.md",
      save: async () => {
        if (failSave) {
          throw new RpcCallError({ code: "io_error", message: "Disk busy" });
        }
        return { rel_path: "notes.md", sha256: "sha-1", size: 6 };
      },
    });

    const setDirtyBufferCount = vi.fn(async () => {});
    const confirmQuit = vi.fn(async (opts?: ConfirmQuitOptions) => {
      buffers.flushPendingRecoveryWrites();
      await Promise.all(buffers.getPendingRecoveryWritePromises());
      if (
        !opts?.ignorePersistenceFailures &&
        buffers.hasRecoveryWriteFailures()
      ) {
        const err = new Error(
          buffers.getRecoveryWriteFailures()[0]?.error ?? "Persistence failed",
        );
        err.name = "PersistenceQuitError";
        throw err;
      }
      opts?.onPersistenceDrained?.();
    });

    const quit = createQuitCoordinator({
      buffers,
      setDirtyBufferCount,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 12 }),
      confirmQuit,
    });

    await quit.requestQuit(12);
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.promptOpen()).toBe(true);
    expect(quit.persistenceFailure()).toBe(true);
    expect(quit.error()).toContain("ENOSPC");
    expect(quit.shouldPreventUnload()).toBe(true);
    expect(setDirtyBufferCount).toHaveBeenCalledWith(1);

    // First save-all fails -> stays in awaiting_decision with error.
    await quit.saveAllAndQuit();
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.error()).toContain("notes.md");

    // Retry save succeeds -> clears dirty buffer and confirms quit with probeGen 12.
    failSave = false;
    failRecovery = false;
    await quit.saveAllAndQuit();
    expect(confirmQuit).toHaveBeenLastCalledWith(
      expect.objectContaining({ probeGen: 12, retryFailedWrites: true }),
    );
    expect(quit.phase()).toBe("completed");
    quit.dispose();
  });

  it("flushes debounced composer, comment, and interview drafts synchronously on quit", async () => {
    vi.useFakeTimers();
    resetDraftRegistryForTest();
    try {
      const writes: Array<{ ns: DraftNamespace; key: string; value: unknown }> =
        [];
      hydrateDraftRegistry(undefined, async (ns, key, value) => {
        writes.push({ ns, key, value });
      });

      recordDraftEdit("local:s1", { parts: ["composer text"], images: [] });
      recordCommentDraftEdit("diff:key1", "inline diff comment");
      recordInterviewDraftEdit("local:s1", "req-1", {
        fingerprint: "fp-1",
        index: 0,
        answers: [
          {
            question_id: "q1",
            selected_option_ids: [],
            free_text: "my interview answer",
          },
        ],
        feedback: "",
      });

      // None written yet while within the <1s debounce window.
      expect(writes).toHaveLength(0);

      const buffers = createDocumentBuffers();
      const quit = createQuitCoordinator({
        buffers,
        flushPendingDraftWrites,
        ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 15 }),
        confirmQuit: async (opts) => {
          opts?.onPersistenceDrained?.();
        },
      });

      await quit.requestQuit(15);
      expect(quit.phase()).toBe("completed");
      expect(writes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ns: "prompt_drafts", key: "local:s1" }),
          expect.objectContaining({
            ns: "comment_drafts",
            key: "diff:key1",
            value: { text: "inline diff comment" },
          }),
          expect.objectContaining({
            ns: "interview_drafts",
            key: JSON.stringify(["local:s1", "req-1"]),
          }),
        ]),
      );
      quit.dispose();
    } finally {
      resetDraftRegistryForTest();
      vi.useRealTimers();
    }
  });

  it("handles PersistenceQuitError with retry or explicit discard consent", async () => {
    const buffers = createDocumentBuffers();
    let failPersistence = true;
    const calls: ConfirmQuitOptions[] = [];

    const quit = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 5 }),
      confirmQuit: async (opts) => {
        calls.push(opts ?? {});
        if (failPersistence && !opts?.ignorePersistenceFailures) {
          const err = new Error("Failed to save settings");
          err.name = "PersistenceQuitError";
          throw err;
        }
        opts?.onPersistenceDrained?.();
      },
    });

    await quit.requestQuit(5);
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.persistenceFailure()).toBe(true);
    expect(quit.error()).toBe("Failed to save settings");

    // Clicking Discard & quit consents to discarding failed persistence writes.
    await quit.discardAndQuit();
    expect(calls[1]?.ignorePersistenceFailures).toBe(true);
    expect(quit.phase()).toBe("completed");

    // Also test retry path on a fresh coordinator.
    failPersistence = true;
    const calls2: ConfirmQuitOptions[] = [];
    const quit2 = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 6 }),
      confirmQuit: async (opts) => {
        calls2.push(opts ?? {});
        if (failPersistence) {
          failPersistence = false;
          const err = new Error("Timeout draining drafts");
          err.name = "PersistenceQuitError";
          throw err;
        }
        opts?.onPersistenceDrained?.();
      },
    });

    await quit2.requestQuit(6);
    expect(quit2.persistenceFailure()).toBe(true);
    await quit2.saveAllAndQuit();
    expect(calls2[1]?.retryFailedWrites).toBe(true);
    expect(quit2.phase()).toBe("completed");

    quit.dispose();
    quit2.dispose();
  });

  it("handles structured quit_cancelled RpcCallError silently and notifies on unexpected errors", async () => {
    const buffers = createDocumentBuffers();
    const onNotifyError = vi.fn();

    const quitCancelled = createQuitCoordinator({
      buffers,
      onNotifyError,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 1 }),
      confirmQuit: async () => {
        throw new RpcCallError({
          code: "quit_cancelled",
          message: "Superseded by fallback dialog",
        });
      },
    });

    await quitCancelled.requestQuit(1);
    expect(quitCancelled.phase()).toBe("idle");
    expect(onNotifyError).not.toHaveBeenCalled();

    const quitErrored = createQuitCoordinator({
      buffers,
      onNotifyError,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 2 }),
      confirmQuit: async () => {
        throw new RpcCallError({
          code: "internal_error",
          message: "Bridge fault",
        });
      },
    });

    await quitErrored.requestQuit(2);
    expect(quitErrored.phase()).toBe("idle");
    expect(onNotifyError).toHaveBeenCalledWith(
      "Could not quit: internal_error · Bridge fault",
    );

    quitCancelled.dispose();
    quitErrored.dispose();
  });

  it("serializes dirty-buffer sync updates and retries with bounded backoff on failure", async () => {
    vi.useFakeTimers();
    const buffers = createDocumentBuffers();
    const sent: number[] = [];
    let failNext = true;

    const quit = createQuitCoordinator({
      buffers,
      dirtySyncBaseRetryMs: 50,
      dirtySyncMaxRetryMs: 200,
      setDirtyBufferCount: async (count) => {
        sent.push(count);
        if (failNext) {
          failNext = false;
          throw new Error("temporary network blip");
        }
      },
    });

    quit.syncDirtyCount(2);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toEqual([2]);

    await vi.advanceTimersByTimeAsync(50);
    expect(sent).toEqual([2, 2]);

    quit.dispose();
  });

  it("prevents uncontrolled unload while recovery or comment-draft writes are pending or failed, and allows after drain succeeds", async () => {
    resetDraftRegistryForTest();
    const buffers = createDocumentBuffers({ recoveryDebounceMs: 200 });
    const recoveryGate = deferred<void>();
    const draftGate = deferred<void>();
    let failCommentWrite = false;

    buffers.setRecoveryWriter(async () => {
      await recoveryGate.promise;
    });
    hydrateDraftRegistry(undefined, async (ns) => {
      if (ns === "comment_drafts") {
        if (failCommentWrite) throw new Error("comment disk full");
        await draftGate.promise;
      }
    });

    const quit = createQuitCoordinator({
      buffers,
      flushPendingDraftWrites,
      hasPendingDraftWrites,
      hasDraftWriteFailures,
      confirmQuit: async (opts) => {
        opts?.onPersistenceDrained?.();
      },
    });

    // Clean state: no unload prevention.
    expect(quit.shouldPreventUnload()).toBe(false);

    // 1. Debounced + in-flight recovery write prevents unload until settled.
    buffers.setFileBuffer(fileStateKey("local:s1", "fs:a.txt"), {
      content: "edited",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "a.txt",
    });
    expect(quit.shouldPreventUnload()).toBe(true);
    buffers.flushPendingRecoveryWrites();
    expect(quit.shouldPreventUnload()).toBe(true);

    recoveryGate.resolve();
    await Promise.all(buffers.getPendingRecoveryWritePromises());
    expect(quit.shouldPreventUnload()).toBe(false);

    // 2. Pending comment-draft write prevents unload until settled.
    recordCommentDraftEdit("diff:[\"local:s1\",\"\",\"a.txt\",\"@\",\"new\",1,1]", "note");
    expect(quit.shouldPreventUnload()).toBe(true);
    flushPendingDraftWrites();
    expect(quit.shouldPreventUnload()).toBe(true);

    draftGate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
    expect(quit.shouldPreventUnload()).toBe(false);

    // 3. Failed comment-draft write prevents unload.
    failCommentWrite = true;
    recordCommentDraftEdit(
      "diff:[\"local:s1\",\"\",\"a.txt\",\"@\",\"new\",1,1]",
      "note 2",
      { immediate: true },
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(quit.shouldPreventUnload()).toBe(true);

    // 4. Coordinated quit drain succeeding allows prompt-free unload.
    await quit.requestConfirmQuit({ ignorePersistenceFailures: true });
    expect(quit.phase()).toBe("completed");
    expect(quit.shouldPreventUnload()).toBe(false);

    quit.dispose();
    resetDraftRegistryForTest();
  });

  it("drains recovery deletions on discardAndQuit even when ignorePersistenceFailures is true, and surfaces deletion errors", async () => {
    const buffers = createDocumentBuffers({ recoveryDebounceMs: 10 });
    const key = fileStateKey("local:s1", "fs:discard-race.txt");
    let deleteGate = deferred<void>();
    let failDelete = false;
    const events: string[] = [];

    buffers.setRecoveryWriter(async (_k, snap) => {
      if (snap !== null) {
        events.push("put");
        return;
      }
      events.push("delete-start");
      await deleteGate.promise;
      if (failDelete) {
        events.push("delete-fail");
        throw new Error("delete I/O error");
      }
      events.push("delete-done");
    });

    buffers.setFileBuffer(key, {
      content: "persisted",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "discard-race.txt",
    });
    buffers.flushPendingRecoveryWrites();
    await Promise.all(buffers.getPendingRecoveryWritePromises());

    let failFirstQuit = true;
    const confirmCalls: ConfirmQuitOptions[] = [];
    const quit = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 7 }),
      confirmQuit: async (opts) => {
        confirmCalls.push(opts ?? {});
        events.push("confirm_quit");
        if (failFirstQuit) {
          failFirstQuit = false;
          const err = new Error("Prior persistence failure");
          err.name = "PersistenceQuitError";
          throw err;
        }
        opts?.onPersistenceDrained?.();
      },
    });

    await quit.requestQuit(7);
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.persistenceFailure()).toBe(true);

    // 1. Discard & quit when deletion fails: must NOT call confirm_quit!
    failDelete = true;
    const failedDiscard = quit.discardAndQuit();
    await Promise.resolve();
    expect(confirmCalls).toHaveLength(1);
    deleteGate.resolve();
    await failedDiscard;

    expect(confirmCalls).toHaveLength(1);
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.persistenceFailure()).toBe(true);
    expect(quit.error()).toContain("delete I/O error");

    // 2. Retry Discard & quit when deletion succeeds: must wait for delete-done BEFORE confirm_quit!
    failDelete = false;
    deleteGate = deferred<void>();
    const okDiscard = quit.discardAndQuit();
    await Promise.resolve();
    expect(confirmCalls).toHaveLength(1);
    deleteGate.resolve();
    await okDiscard;

    expect(confirmCalls).toHaveLength(2);
    expect(confirmCalls[1]?.ignorePersistenceFailures).toBe(true);
    expect(quit.phase()).toBe("completed");
    expect(events.indexOf("delete-done")).toBeGreaterThan(-1);
    expect(events.indexOf("delete-done")).toBeLessThan(events.lastIndexOf("confirm_quit"));

    quit.dispose();
  });

  it("Astra UI M1: preserves structured persistence failure categories, supports retryQuit without disk save, and preserves dirty buffers on non-recovery discard", async () => {
    const buffers = createDocumentBuffers();
    const saveSpy = vi.fn(async () => ({
      rel_path: "src/main.ts",
      content: "edited",
      sha256: "sha-2",
      size: 6,
      seq: 1,
    }));
    buffers.setFileBuffer(fileStateKey("local:s1", "file:src/main.ts"), {
      content: "edited",
      baseSha256: "sha-1",
      diskContent: "orig",
      dirty: true,
      relPath: "src/main.ts",
      save: saveSpy,
    });

    const calls: ConfirmQuitOptions[] = [];
    let failSettings = true;
    const quit = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 9 }),
      confirmQuit: async (opts) => {
        calls.push(opts ?? {});
        if (failSettings && !opts?.ignorePersistenceFailures) {
          throw new PersistenceQuitError(
            "Failed to save settings before quitting: disk full",
            {
              timedOut: false,
              categories: ["preferences"],
              items: [
                { category: "preferences", key: "theme", error: "disk full" },
              ],
            },
          );
        }
        opts?.onPersistenceDrained?.();
      },
    });

    await quit.requestQuit(9);
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.persistenceFailure()).toBe(true);
    expect(quit.persistenceFailureDetails()).toEqual({
      timedOut: false,
      categories: ["preferences"],
      items: [{ category: "preferences", key: "theme", error: "disk full" }],
    });

    // Retry quits by retrying failed persistence writes without forcing a disk save of unrelated dirty buffers.
    failSettings = false;
    await quit.retryQuit();
    expect(saveSpy).not.toHaveBeenCalled();
    expect(calls[1]?.retryFailedWrites).toBe(true);
    expect(quit.phase()).toBe("completed");
    expect(buffers.hasAnyDirtyBuffers()).toBe(true);

    // Discard on a preferences-only failure must NOT discard unrelated dirty editor buffers.
    failSettings = true;
    const quit2 = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 10 }),
      confirmQuit: async (opts) => {
        if (failSettings && !opts?.ignorePersistenceFailures) {
          throw new PersistenceQuitError(
            "Failed to save settings before quitting: disk full",
            {
              timedOut: false,
              categories: ["preferences"],
              items: [
                { category: "preferences", key: "theme", error: "disk full" },
              ],
            },
          );
        }
        opts?.onPersistenceDrained?.();
      },
    });
    await quit2.requestQuit(10);
    await quit2.discardAndQuit();
    expect(quit2.phase()).toBe("completed");
    expect(buffers.hasAnyDirtyBuffers()).toBe(true);

    quit.dispose();
    quit2.dispose();
  });

  it("R79 #2: discardAndQuit refuses to bypass editor recovery when a recovery failure occurred after a non-recovery dialog opened", async () => {
    const buffers = createDocumentBuffers();
    buffers.setRecoveryWriter(async () => {
      throw new Error("disk full on recovery");
    });
    buffers.setFileBuffer(fileStateKey("local:s1", "file:src/main.ts"), {
      content: "edited",
      baseSha256: "sha-1",
      diskContent: "orig",
      dirty: true,
      relPath: "src/main.ts",
    });

    const confirmCalls: ConfirmQuitOptions[] = [];
    const quit = createQuitCoordinator({
      buffers,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 11 }),
      confirmQuit: async (opts) => {
        confirmCalls.push(opts ?? {});
        if (!opts?.ignorePersistenceFailures) {
          throw new PersistenceQuitError(
            "Timed out waiting for pending settings to finish.",
            {
              timedOut: true,
              categories: ["preferences"],
              items: [
                { category: "preferences", key: "theme", error: "Timed out" },
              ],
            },
          );
        }
        opts?.onPersistenceDrained?.();
      },
    });

    await quit.requestQuit(11);
    expect(quit.phase()).toBe("awaiting_decision");
    // Flush recovery write so it fails AFTER the preferences-only dialog opened.
    buffers.flushPendingRecoveryWrites();
    await Promise.allSettled(buffers.getPendingRecoveryWritePromises());
    expect(buffers.hasRecoveryWriteFailures()).toBe(true);

    // Clicking Discard & quit must NOT quit or discard dirty buffers yet;
    // it must re-open the decision prompt with editorRecovery included for explicit consent.
    await quit.discardAndQuit();
    expect(quit.phase()).toBe("awaiting_decision");
    expect(confirmCalls).toHaveLength(1);
    expect(quit.persistenceFailureDetails()?.categories).toContain("editorRecovery");
    expect(buffers.hasAnyDirtyBuffers()).toBe(true);

    // Second Discard & quit now has explicit editor-recovery consent.
    await quit.discardAndQuit();
    expect(quit.phase()).toBe("completed");
    expect(confirmCalls).toHaveLength(2);
    expect(confirmCalls[1]?.ignorePersistenceFailures).toBe(true);
    expect(confirmCalls[1]?.ignoreEditorRecoveryFailures).toBe(true);
    expect(buffers.hasAnyDirtyBuffers()).toBe(false);

    quit.dispose();
  });
});
