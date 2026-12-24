import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createQuitCoordinator } from "./quitCoordinator";

function makeBuffers(dirtyCount = 0) {
  const dirty = Array.from({ length: dirtyCount }, (_, i) => ({
    key: `local:s1:file-${i}.ts`,
    sessionId: "local:s1",
    relPath: `file-${i}.ts`,
    title: `file-${i}.ts`,
    content: "edited",
    savedContent: "orig",
    baseSha256: "sha",
    dirty: true,
    saving: false,
    conflict: null,
  }));
  return {
    getAllDirtyBuffers: vi.fn(() => dirty as never),
    hasAnyDirtyBuffers: vi.fn(() => dirty.length > 0),
    saveAllDirtyBuffers: vi.fn(async () => ({ saved: 0, failed: [] })),
    discardAllDirtyBuffers: vi.fn(),
    flushPendingRecoveryWrites: vi.fn(),
    getPendingRecoveryDeletionPromises: vi.fn(() => []),
    getRecoveryDeletionFailures: vi.fn(() => []),
    hasRecoveryWriteFailures: vi.fn(() => false),
    hasUnpersistedDirtyBuffers: vi.fn(() => false),
  };
}

describe("quitCoordinator.openPersistenceFailure (updater fallback)", () => {
  it("opens the persistence-failure modal and resets cleanly on cancel", () => {
    createRoot((dispose) => {
      const setDirtyBufferCount = vi.fn(async () => {});
      const coordinator = createQuitCoordinator({
        buffers: makeBuffers(1),
        setDirtyBufferCount,
      });

      expect(coordinator.promptOpen()).toBe(false);
      expect(coordinator.persistenceFailure()).toBe(false);

      coordinator.openPersistenceFailure("Disk full while writing recovery copy");

      expect(coordinator.promptOpen()).toBe(true);
      expect(coordinator.persistenceFailure()).toBe(true);
      expect(coordinator.error()).toBe("Disk full while writing recovery copy");
      expect(setDirtyBufferCount).toHaveBeenCalledWith(1);

      coordinator.cancelQuit();
      expect(coordinator.promptOpen()).toBe(false);
      expect(coordinator.persistenceFailure()).toBe(false);
      expect(coordinator.error()).toBe("");
      expect(coordinator.phase()).toBe("idle");

      coordinator.dispose();
      dispose();
    });
  });
});
