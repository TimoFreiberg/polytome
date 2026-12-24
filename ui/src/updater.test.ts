import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { UpdateStateSnapshot } from "./bridge-contract";

vi.mock("./TerminalPane", () => ({
  disposeSessionTerminal: vi.fn(),
  pruneSessionTerminals: vi.fn(),
  reconcileTerminalsOnReconnect: vi.fn(),
}));

import { shouldApplyUpdateState } from "./live";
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

describe("shouldApplyUpdateState (monotonic state_revision guard)", () => {
  const snap = (
    status: UpdateStateSnapshot["status"],
    state_revision?: number,
    progress_percent?: number,
  ): UpdateStateSnapshot => ({
    current_version: "0.1.0",
    status,
    ...(state_revision !== undefined ? { state_revision } : {}),
    ...(progress_percent !== undefined ? { progress_percent } : {}),
  });

  it("accepts initial snapshot and strictly increasing revisions", () => {
    expect(shouldApplyUpdateState(null, snap("idle", 1))).toBe(true);
    expect(shouldApplyUpdateState(snap("idle", 1), snap("available", 2))).toBe(
      true,
    );
    expect(
      shouldApplyUpdateState(snap("downloading", 3, 0), snap("downloading", 5, 42)),
    ).toBe(true);
    expect(
      shouldApplyUpdateState(
        snap("downloading", 5, 42),
        snap("ready_to_install", 6, 100),
      ),
    ).toBe(true);
  });

  it("rejects stale or duplicate revisions from late RPC responses", () => {
    const current = snap("downloading", 5, 85);
    expect(shouldApplyUpdateState(current, snap("idle", 1))).toBe(false);
    expect(shouldApplyUpdateState(current, snap("downloading", 3, 0))).toBe(
      false,
    );
    expect(shouldApplyUpdateState(current, snap("downloading", 5, 85))).toBe(
      false,
    );
    expect(shouldApplyUpdateState(current, snap("idle"))).toBe(false);
    expect(shouldApplyUpdateState(current, snap("idle", 0))).toBe(false);
  });

  it("allows unversioned transitions when neither snapshot carries a positive revision", () => {
    expect(shouldApplyUpdateState(snap("idle"), snap("available"))).toBe(true);
    expect(shouldApplyUpdateState(snap("idle", 0), snap("available", 0))).toBe(
      true,
    );
  });
});
