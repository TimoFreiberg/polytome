import { afterEach, describe, expect, it, vi } from "vitest";
import { createDocumentBuffers, fileStateKey } from "./documentBuffers";
import {
  createQuitCoordinator,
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

  it("prompts on dirty buffers, handles save failure retry, and confirms once clean", async () => {
    const buffers = createDocumentBuffers();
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
      opts?.onPersistenceDrained?.();
    });

    const quit = createQuitCoordinator({
      buffers,
      setDirtyBufferCount,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 11 }),
      confirmQuit,
    });

    await quit.requestQuit(11);
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.promptOpen()).toBe(true);
    expect(setDirtyBufferCount).toHaveBeenCalledWith(1);
    expect(confirmQuit).not.toHaveBeenCalled();

    // First save-all fails -> stays in awaiting_decision with error.
    await quit.saveAllAndQuit();
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.error()).toContain("notes.md");
    expect(confirmQuit).not.toHaveBeenCalled();

    // Retry succeeds -> drains persistence and confirms quit with probeGen 11.
    failSave = false;
    await quit.saveAllAndQuit();
    expect(confirmQuit).toHaveBeenCalledWith(
      expect.objectContaining({ probeGen: 11, retryFailedWrites: true }),
    );
    expect(quit.phase()).toBe("completed");
    quit.dispose();
  });

  it("re-opens decision modal when a buffer becomes dirty during persistence drain", async () => {
    const buffers = createDocumentBuffers();
    const setDirtyBufferCount = vi.fn(async () => {});
    const confirmQuit = vi.fn(async () => {
      // Simulate buffer becoming dirty while confirmQuit is draining.
      buffers.setFileDirty(fileStateKey("local:s1", "fs:late.txt"), true);
    });

    const quit = createQuitCoordinator({
      buffers,
      setDirtyBufferCount,
      ackQuitProbe: async () => ({ acknowledged: true, probe_gen: 3 }),
      confirmQuit,
    });

    await quit.requestQuit(3);
    expect(quit.phase()).toBe("awaiting_decision");
    expect(quit.promptOpen()).toBe(true);
    expect(quit.shouldPreventUnload()).toBe(true);
    expect(setDirtyBufferCount).toHaveBeenCalledWith(1);
    quit.dispose();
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
});
