import { describe, expect, it, vi } from "vitest";
import {
  createDocumentBuffers,
  fileStateKey,
  loadWordWrapPref,
  saveWordWrapPref,
  wordWrapPrefKey,
  type FileBufferEntry,
} from "./documentBuffers";
import { RpcCallError } from "./transport";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("DocumentBuffers service", () => {
  it("debounces per buffer and cancels pending writes on close or conflict", async () => {
    vi.useFakeTimers();
    try {
      const svc = createDocumentBuffers();
      const session = "local:s1";
      const save = vi.fn(async () => ({ rel_path: "a", sha256: "next", size: 2 }));
      const edit = (pane: string, content: string) => {
        svc.setFileBuffer(fileStateKey(session, pane), {
          content, baseSha256: "base", diskContent: "", dirty: true, relPath: pane, save,
        });
        svc.scheduleAutosave(session, pane);
      };
      edit("a", "1");
      edit("b", "2");
      edit("c", "3");
      await vi.advanceTimersByTimeAsync(500);
      edit("a", "12");
      svc.clearFileBuffer(session, "b");
      svc.updateFileBuffer(fileStateKey(session, "c"), (entry) => ({
        ...entry, conflict: { diskContent: "external", currentHash: "other" },
      }));
      await vi.advanceTimersByTimeAsync(599);
      expect(save).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(save).toHaveBeenCalledExactlyOnceWith("12", "base");
      expect(await svc.saveFileBuffer(session, "c")).toBe("conflict");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a watcher conflict if a write acknowledgement arrives late", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:a");
    const write = deferred<{ rel_path: string; sha256: string; size: number }>();
    svc.setFileBuffer(key, {
      content: "mine", diskContent: "old", baseSha256: "base", dirty: true,
      relPath: "a", save: () => write.promise,
    });
    const pending = svc.saveFileBuffer("local:s1", "fs:a");
    const conflict = { diskContent: "external", currentHash: "other" };
    svc.updateFileBuffer(key, (entry) => ({ ...entry, content: "newer", conflict }));
    write.resolve({ rel_path: "a", sha256: "saved", size: 4 });
    await pending;
    expect(svc.getFileBuffer(key)).toMatchObject({ content: "newer", dirty: true, conflict });
  });

  it("serializes concurrent saves and re-runs once when edits arrive mid-save", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:notes.txt");
    const firstWrite = deferred<{ rel_path: string; sha256: string; size: number }>();
    const secondWrite = deferred<{ rel_path: string; sha256: string; size: number }>();
    const writes: Array<{ content: string; expectedSha256: string | null }> = [];

    const save = vi.fn(
      (content: string, expectedSha256: string | null) => {
        writes.push({ content, expectedSha256 });
        return writes.length === 1 ? firstWrite.promise : secondWrite.promise;
      },
    );

    svc.setFileBuffer(key, {
      content: "v1",
      baseSha256: "sha-0",
      diskContent: "v0",
      dirty: true,
      relPath: "notes.txt",
      save,
    });

    const p1 = svc.saveFileBuffer("local:s1", "fs:notes.txt");
    expect(svc.isFileSaving(key)).toBe(true);
    expect(svc.hasActiveSave(key)).toBe(true);
    expect(svc.hasPendingWriteContent(key, "v1")).toBe(true);
    expect(writes).toEqual([{ content: "v1", expectedSha256: "sha-0" }]);

    // User edits buffer while first save is in flight and triggers another save.
    svc.updateFileBuffer(key, (cur) => ({ ...cur, content: "v2", dirty: true }));
    const p2 = svc.saveFileBuffer("local:s1", "fs:notes.txt");
    expect(writes).toHaveLength(1);

    // Finish first save -> buffer stays dirty with updated baseSha256 and second write starts.
    firstWrite.resolve({ rel_path: "notes.txt", sha256: "sha-1", size: 2 });
    await Promise.resolve();
    await Promise.resolve();

    expect(writes).toEqual([
      { content: "v1", expectedSha256: "sha-0" },
      { content: "v2", expectedSha256: "sha-1" },
    ]);
    expect(svc.hasPendingWriteContent(key, "v2")).toBe(true);

    secondWrite.resolve({ rel_path: "notes.txt", sha256: "sha-2", size: 2 });
    const [outcome1, outcome2] = await Promise.all([p1, p2]);

    expect(outcome1).toBe("saved");
    expect(outcome2).toBe("saved");
    expect(svc.isFileSaving(key)).toBe(false);
    expect(svc.hasActiveSave(key)).toBe(false);
    expect(svc.hasPendingWriteContent(key, "v2")).toBe(false);
    expect(svc.hasAnyDirtyBuffers()).toBe(false);
    expect(svc.getFileBuffer(key)).toBeUndefined();
    expect(svc.getSavedSnapshot(key)).toEqual({
      rel_path: "notes.txt",
      content: "v2",
      sha256: "sha-2",
      size: 2,
      seq: 2,
    });
  });

  it("handles file_conflict via structured RpcCallError and adopts identical disk content", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:a.txt");
    const onConflict = vi.fn();

    svc.setFileBuffer(key, {
      content: "local edit",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "a.txt",
      save: async () => {
        throw new RpcCallError({
          code: "file_conflict",
          message: "Stale sha",
          http_status: 409,
        });
      },
      readLatest: async () => ({
        rel_path: "a.txt",
        content: "external edit",
        sha256: "sha-ext",
        size: 13,
      }),
    });

    const outcome = await svc.runQueuedSave("local:s1", "fs:a.txt", {
      onConflict,
    });
    expect(outcome).toBe("conflict");
    expect(onConflict).toHaveBeenCalledTimes(1);
    expect(svc.getFileBuffer(key)?.conflict).toEqual({
      diskContent: "external edit",
      currentHash: "sha-ext",
      deleted: false,
    });
    expect(svc.isFileDirty(key)).toBe(true);

    // If disk already matches buffer content, conflict is auto-adopted as saved.
    const key2 = fileStateKey("local:s1", "fs:b.txt");
    svc.setFileBuffer(key2, {
      content: "same content",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "b.txt",
      save: async () => {
        throw new RpcCallError({
          code: "file_conflict",
          message: "Stale sha",
          http_status: 409,
        });
      },
      readLatest: async () => ({
        rel_path: "b.txt",
        content: "same content",
        sha256: "sha-same",
        size: 12,
      }),
    });

    expect(await svc.saveFileBuffer("local:s1", "fs:b.txt")).toBe("saved");
    expect(svc.getSavedSnapshot(key2)).toEqual({
      rel_path: "b.txt",
      content: "same content",
      sha256: "sha-same",
      size: 12,
      seq: 1,
    });
    expect(svc.isFileDirty(key2)).toBe(false);
  });

  it("reports partial failures in saveAllDirtyBuffers", async () => {
    const svc = createDocumentBuffers();
    const okEntry: FileBufferEntry = {
      content: "ok",
      baseSha256: "s0",
      diskContent: "old",
      dirty: true,
      relPath: "dir/ok.txt",
      save: async () => ({ rel_path: "dir/ok.txt", sha256: "s1", size: 2 }),
    };
    const conflictEntry: FileBufferEntry = {
      content: "mine",
      baseSha256: "s0",
      diskContent: "old",
      dirty: true,
      relPath: "dir/conflict.txt",
      save: async () => {
        throw new RpcCallError({ code: "file_conflict", message: "conflict" });
      },
      readLatest: async () => ({
        content: "theirs",
        sha256: "s-theirs",
      }),
    };
    const errEntry: FileBufferEntry = {
      content: "fail",
      baseSha256: "s0",
      diskContent: "old",
      dirty: true,
      relPath: "dir/err.txt",
      save: async () => {
        throw new RpcCallError({ code: "io_error", message: "Disk full" });
      },
    };

    svc.setFileBuffer(fileStateKey("local:s1", "fs:dir/ok.txt"), okEntry);
    svc.setFileBuffer(
      fileStateKey("local:s1", "fs:dir/conflict.txt"),
      conflictEntry,
    );
    svc.setFileBuffer(fileStateKey("local:s1", "fs:dir/err.txt"), errEntry);

    const res = await svc.saveAllDirtyBuffers();
    expect(res.saved).toBe(1);
    expect(res.failed).toEqual([
      {
        sessionKey: "local:s1",
        paneId: "fs:dir/conflict.txt",
        title: "conflict.txt",
        reason: "conflict",
      },
      {
        sessionKey: "local:s1",
        paneId: "fs:dir/err.txt",
        title: "err.txt",
        reason: "error",
      },
    ]);
    expect(svc.getDirtyBufferCount()).toBe(2);
    expect(
      svc.getFileBuffer(fileStateKey("local:s1", "fs:dir/err.txt"))?.saveError,
    ).toContain("Disk full");
  });

  it("clears per-session buffers without affecting other sessions, and discards all buffers", async () => {
    const svc = createDocumentBuffers();
    const k1 = fileStateKey("local:s1", "fs:one.ts");
    const k2 = fileStateKey("local:s2", "fs:two.ts");
    const s1Save = deferred<{ rel_path: string; sha256: string; size: number }>();

    svc.setFileBuffer(k1, {
      content: "1",
      baseSha256: "a",
      diskContent: "0",
      dirty: true,
      relPath: "one.ts",
      save: () => s1Save.promise,
    });
    svc.setFileBuffer(k2, {
      content: "2",
      baseSha256: "b",
      diskContent: "0",
      dirty: true,
      relPath: "two.ts",
    });

    const inflight = svc.saveFileBuffer("local:s1", "fs:one.ts");
    expect(svc.hasActiveSave(k1)).toBe(true);

    svc.clearSessionFileBuffers("local:s1");
    expect(svc.getDirtyFilesForSession("local:s1")).toEqual([]);
    expect(svc.getDirtyFilesForSession("local:s2")).toEqual(["two.ts"]);
    expect(svc.hasActiveSave(k1)).toBe(false);

    // Late resolution of cleared session save must not resurrect buffer state.
    s1Save.resolve({ rel_path: "one.ts", sha256: "a2", size: 1 });
    await inflight;
    expect(svc.getFileBuffer(k1)).toBeUndefined();

    svc.discardAllDirtyBuffers();
    expect(svc.hasAnyDirtyBuffers()).toBe(false);
    expect(svc.getAllDirtyBuffers()).toEqual([]);
  });

  it("tracks dirty counts and notifies subscribers on transitions", () => {
    const svc = createDocumentBuffers();
    const counts: number[] = [];
    const unsubscribe = svc.subscribeDirtyCount((n) => counts.push(n));

    const k1 = fileStateKey("local:s1", "fs:a.md");
    const k2 = fileStateKey("local:s1", "fs:b.md");
    svc.setFileDirty(k1, true);
    svc.setFileDirty(k1, true); // no-op duplicate
    svc.setFileDirty(k2, true);
    svc.setFileDirty(k1, false);
    svc.discardAllDirtyBuffers();

    unsubscribe();
    svc.setFileDirty(k1, true); // after unsubscribe

    expect(counts).toEqual([1, 2, 1, 0]);
  });

  it("publishes authoritative saved disk snapshot without component-owned onSaved callbacks", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:notes.md");
    const writes: Array<{ content: string; expectedSha256: string | null }> = [];
    let writeCount = 0;

    const save = vi.fn(async (content: string, expectedSha256: string | null) => {
      writes.push({ content, expectedSha256 });
      writeCount += 1;
      return { rel_path: "notes.md", sha256: `sha-${writeCount}`, size: content.length };
    });

    // Viewer #1 dirties the file; no onSaved callback is attached to the buffer.
    svc.setFileBuffer(key, {
      content: "edited-v1",
      baseSha256: "sha-0",
      diskContent: "orig-v0",
      dirty: true,
      relPath: "notes.md",
      save,
    });

    // Viewer #2 saves the dirty buffer after viewer #1 is gone.
    expect(await svc.saveFileBuffer("local:s1", "fs:notes.md")).toBe("saved");
    expect(svc.getFileBuffer(key)).toBeUndefined();
    const snap1 = svc.getSavedSnapshot(key);
    expect(snap1).toEqual({
      rel_path: "notes.md",
      content: "edited-v1",
      sha256: "sha-1",
      size: "edited-v1".length,
      seq: 1,
    });

    // Next edit & save uses the authoritative saved snapshot's sha-1 as expectedSha256.
    svc.setFileBuffer(key, {
      content: "edited-v2",
      baseSha256: snap1!.sha256,
      diskContent: snap1!.content,
      dirty: true,
      relPath: "notes.md",
      save,
    });
    expect(await svc.saveFileBuffer("local:s1", "fs:notes.md")).toBe("saved");
    expect(writes).toEqual([
      { content: "edited-v1", expectedSha256: "sha-0" },
      { content: "edited-v2", expectedSha256: "sha-1" },
    ]);
    expect(svc.getSavedSnapshot(key)).toEqual({
      rel_path: "notes.md",
      content: "edited-v2",
      sha256: "sha-2",
      size: "edited-v2".length,
      seq: 2,
    });
  });

  it("reports deleted: true only on not_found conflict reads and preserves dirty buffer on other read errors", async () => {
    const svc = createDocumentBuffers();

    // Case 1: non-not_found RpcCallError must NOT report deleted: true.
    const kIo = fileStateKey("local:s1", "fs:io-fail.txt");
    const onConflictIo = vi.fn();
    const onErrorIo = vi.fn();
    svc.setFileBuffer(kIo, {
      content: "unsaved local work",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "io-fail.txt",
      save: async () => {
        throw new RpcCallError({
          code: "file_conflict",
          message: "Stale sha",
          http_status: 409,
        });
      },
      readLatest: async () => {
        throw new RpcCallError({
          code: "permission_denied",
          message: "Permission denied",
          http_status: 403,
        });
      },
    });

    const ioOutcome = await svc.runQueuedSave("local:s1", "fs:io-fail.txt", {
      onConflict: onConflictIo,
      onError: onErrorIo,
    });
    expect(ioOutcome).toBe("error");
    expect(onConflictIo).not.toHaveBeenCalled();
    expect(onErrorIo).toHaveBeenCalledTimes(1);
    const ioBuf = svc.getFileBuffer(kIo);
    expect(ioBuf?.dirty).toBe(true);
    expect(ioBuf?.content).toBe("unsaved local work");
    expect(ioBuf?.conflict).toBeUndefined();
    expect(ioBuf?.saveError).toContain("Permission denied");

    // Case 2: generic Error (e.g. transport disconnect) must NOT report deleted: true.
    const kNet = fileStateKey("local:s1", "fs:net-fail.txt");
    svc.setFileBuffer(kNet, {
      content: "local draft",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "net-fail.txt",
      save: async () => {
        throw new RpcCallError({ code: "file_conflict", message: "Stale sha" });
      },
      readLatest: async () => {
        throw new Error("Bridge disconnected");
      },
    });

    expect(await svc.saveFileBuffer("local:s1", "fs:net-fail.txt")).toBe("error");
    const netBuf = svc.getFileBuffer(kNet);
    expect(netBuf?.dirty).toBe(true);
    expect(netBuf?.content).toBe("local draft");
    expect(netBuf?.conflict).toBeUndefined();
    expect(netBuf?.saveError).toContain("Bridge disconnected");

    // Case 3: structured RpcCallError with code === "not_found" DOES report deleted: true.
    const kDel = fileStateKey("local:s1", "fs:deleted.txt");
    const onConflictDel = vi.fn();
    svc.setFileBuffer(kDel, {
      content: "orphan edit",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "deleted.txt",
      save: async () => {
        throw new RpcCallError({ code: "file_conflict", message: "Stale sha" });
      },
      readLatest: async () => {
        throw new RpcCallError({
          code: "not_found",
          message: "No such file",
          http_status: 404,
        });
      },
    });

    const delOutcome = await svc.runQueuedSave("local:s1", "fs:deleted.txt", {
      onConflict: onConflictDel,
    });
    expect(delOutcome).toBe("conflict");
    expect(onConflictDel).toHaveBeenCalledTimes(1);
    expect(svc.getFileBuffer(kDel)?.conflict).toEqual({
      diskContent: "",
      currentHash: null,
      deleted: true,
    });
  });

  it("tracks monotonic editRev per buffer and clears it on session clear", () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:doc.txt");

    expect(svc.getEditRev(key)).toBe(0);
    expect(svc.bumpEditRev(key)).toBe(1);
    expect(svc.bumpEditRev(key)).toBe(2);
    expect(svc.getEditRev(key)).toBe(2);

    // Clearing the buffer entry alone does not reset editRev.
    svc.clearFileBuffer("local:s1", "fs:doc.txt");
    expect(svc.getEditRev(key)).toBe(2);
    expect(svc.bumpEditRev(key)).toBe(3);

    // Clearing the session resets editRev.
    svc.clearSessionFileBuffers("local:s1");
    expect(svc.getEditRev(key)).toBe(0);
  });

  it("migrates dirty buffers, saved snapshots, editRevs, and in-flight saves on migrateSessionBuffers", async () => {
    const svc = createDocumentBuffers();
    const draftId = "new:draft-1";
    const realId = "local:sess-1";
    const draftDirtyKey = fileStateKey(draftId, "fs:src/a.ts");
    const realDirtyKey = fileStateKey(realId, "fs:src/a.ts");
    const draftSavingKey = fileStateKey(draftId, "fs:src/b.ts");
    const realSavingKey = fileStateKey(realId, "fs:src/b.ts");
    const draftFlagKey = fileStateKey(draftId, "fs:src/c.ts");
    const realFlagKey = fileStateKey(realId, "fs:src/c.ts");

    const inFlightWrite = deferred<{ rel_path: string; sha256: string; size: number }>();

    svc.setFileBuffer(draftDirtyKey, {
      content: "dirty-a",
      baseSha256: "sha-a0",
      diskContent: "orig-a",
      dirty: true,
      relPath: "src/a.ts",
      targetKey: "draft:local\0/tmp/repo",
      save: async () => ({ rel_path: "src/a.ts", sha256: "sha-a1", size: 7 }),
    });
    svc.bumpEditRev(draftDirtyKey);
    svc.bumpEditRev(draftDirtyKey);

    svc.setFileBuffer(draftSavingKey, {
      content: "saving-b",
      baseSha256: "sha-b0",
      diskContent: "orig-b",
      dirty: true,
      relPath: "src/b.ts",
      targetKey: "draft:local\0/tmp/repo",
      save: () => inFlightWrite.promise,
    });
    svc.setFileDirty(draftFlagKey, true);

    expect(svc.hasSessionDirtyOrSavingBuffers(draftId)).toBe(true);
    expect(svc.hasSessionDirtyOrSavingBuffers(realId)).toBe(false);

    // Start saving b.ts under draftId before promotion.
    const savePromise = svc.saveFileBuffer(draftId, "fs:src/b.ts");
    expect(svc.isFileSaving(draftSavingKey)).toBe(true);
    expect(svc.hasPendingWriteContent(draftSavingKey, "saving-b")).toBe(true);

    // Promote draft -> real session while save is in flight.
    svc.migrateSessionBuffers(draftId, realId);

    // Old draft has no remaining dirty, saving, or revision state.
    expect(svc.hasSessionDirtyOrSavingBuffers(draftId)).toBe(false);
    expect(svc.getFileBuffer(draftDirtyKey)).toBeUndefined();
    expect(svc.getFileBuffer(draftSavingKey)).toBeUndefined();
    expect(svc.isFileDirty(draftFlagKey)).toBe(false);
    expect(svc.isFileSaving(draftSavingKey)).toBe(false);
    expect(svc.hasActiveSave(draftSavingKey)).toBe(false);
    expect(svc.getEditRev(draftDirtyKey)).toBe(0);

    // New real session owns everything (with draft targetKey cleared so real session adopts cleanly).
    expect(svc.hasSessionDirtyOrSavingBuffers(realId)).toBe(true);
    expect(svc.getFileBuffer(realDirtyKey)?.content).toBe("dirty-a");
    expect(svc.getFileBuffer(realDirtyKey)?.targetKey).toBeUndefined();
    expect(svc.getEditRev(realDirtyKey)).toBe(2);
    expect(svc.isFileDirty(realFlagKey)).toBe(true);
    expect(svc.isFileSaving(realSavingKey)).toBe(true);
    expect(svc.hasActiveSave(realSavingKey)).toBe(true);
    expect(svc.hasPendingWriteContent(realSavingKey, "saving-b")).toBe(true);

    // Complete the in-flight save -> publishes snapshot and clears buffer under realId!
    inFlightWrite.resolve({ rel_path: "src/b.ts", sha256: "sha-b1", size: 8 });
    expect(await savePromise).toBe("saved");

    expect(svc.isFileSaving(realSavingKey)).toBe(false);
    expect(svc.hasActiveSave(realSavingKey)).toBe(false);
    expect(svc.hasPendingWriteContent(realSavingKey, "saving-b")).toBe(false);
    expect(svc.getFileBuffer(realSavingKey)).toBeUndefined();
    expect(svc.getSavedSnapshot(realSavingKey)).toMatchObject({
      rel_path: "src/b.ts",
      content: "saving-b",
      sha256: "sha-b1",
      size: 8,
    });
    expect(svc.getSavedSnapshot(draftSavingKey)).toBeUndefined();

    // Saving the migrated dirty buffer works under realId.
    expect(await svc.saveFileBuffer(realId, "fs:src/a.ts")).toBe("saved");
    expect(svc.getSavedSnapshot(realDirtyKey)).toMatchObject({
      rel_path: "src/a.ts",
      content: "dirty-a",
      sha256: "sha-a1",
    });
  });

  it("refuses to save when buffer targetKey mismatches expectedTargetKey", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("new:d1", "fs:src/main.ts");
    const saveA = vi.fn(async () => ({
      rel_path: "src/main.ts",
      sha256: "sha-a1",
      size: 6,
    }));
    const onError = vi.fn();

    svc.setFileBuffer(key, {
      content: "edit-a",
      baseSha256: "sha-a0",
      diskContent: "orig-a",
      dirty: true,
      relPath: "src/main.ts",
      targetKey: "draft:local\0/tmp/rootA",
      save: saveA,
    });

    const outcome = await svc.runQueuedSave("new:d1", "fs:src/main.ts", {
      expectedTargetKey: "draft:local\0/tmp/rootB",
      onError,
    });

    expect(outcome).toBe("error");
    expect(saveA).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("releases savedSnapshots and editRevs on tab close only once viewer, read, save, and dirty state finish", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:src/doc.ts");
    const write = deferred<{ rel_path: string; sha256: string; size: number }>();

    const releaseViewer = svc.retainFileViewer(key);
    const endRead = svc.beginFileRead(key);
    svc.bumpEditRev(key);
    svc.setFileBuffer(key, {
      content: "v1",
      baseSha256: "sha-0",
      diskContent: "v0",
      dirty: true,
      relPath: "src/doc.ts",
      save: () => write.promise,
    });

    const savePromise = svc.saveFileBuffer("local:s1", "fs:src/doc.ts");

    // Tab closes while viewer, read, and save are still active -> deferred.
    expect(svc.releaseFileMetadataIfUnused("local:s1", "fs:src/doc.ts")).toBe(false);
    expect(svc.getEditRev(key)).toBe(1);

    // Viewer unmounts -> read & save still active.
    releaseViewer();
    expect(svc.getEditRev(key)).toBe(1);

    // Save finishes -> snapshot created, but pending read is still active.
    write.resolve({ rel_path: "src/doc.ts", sha256: "sha-1", size: 2 });
    await savePromise;
    expect(svc.getSavedSnapshot(key)?.sha256).toBe("sha-1");
    expect(svc.getEditRev(key)).toBe(1);

    // Pending read finishes -> all retainers gone, metadata automatically released!
    endRead();
    expect(svc.getSavedSnapshot(key)).toBeUndefined();
    expect(svc.getEditRev(key)).toBe(0);

    // Reopening a viewer cancels a pending deferred release.
    svc.bumpEditRev(key);
    const r1 = svc.retainFileViewer(key);
    expect(svc.releaseFileMetadataIfUnused("local:s1", "fs:src/doc.ts")).toBe(false);
    const r2 = svc.retainFileViewer(key); // cancels pending release
    r1();
    r2();
    expect(svc.getEditRev(key)).toBe(1);
    // Explicit release with no retainers releases immediately.
    expect(svc.releaseFileMetadataIfUnused("local:s1", "fs:src/doc.ts")).toBe(true);
    expect(svc.getEditRev(key)).toBe(0);
  });

  it("M1: migrates active viewer and pending read handles so release callbacks decrement the migrated key", async () => {
    const svc = createDocumentBuffers();
    const draftId = "new:draft-m1";
    const realId = "local:sess-m1";
    const paneId = "fs:src/m1.ts";
    const draftKey = fileStateKey(draftId, paneId);
    const realKey = fileStateKey(realId, paneId);

    const releaseViewer = svc.retainFileViewer(draftKey);
    const endRead = svc.beginFileRead(draftKey);
    svc.bumpEditRev(draftKey);
    svc.setFileBuffer(draftKey, {
      content: "saved-v1",
      baseSha256: "sha-0",
      diskContent: "v0",
      dirty: true,
      relPath: "src/m1.ts",
      save: async () => ({ rel_path: "src/m1.ts", sha256: "sha-1", size: 8 }),
    });
    expect(await svc.saveFileBuffer(draftId, paneId)).toBe("saved");
    expect(svc.getSavedSnapshot(draftKey)?.sha256).toBe("sha-1");

    // Promote draft -> real session while viewer and read handles are still held.
    svc.migrateSessionBuffers(draftId, realId);
    expect(svc.getSavedSnapshot(realKey)?.sha256).toBe("sha-1");
    expect(svc.getEditRev(realKey)).toBe(1);

    // Tab closes on promoted session: deferred because migrated viewer + read are still active.
    expect(svc.releaseFileMetadataIfUnused(realId, paneId)).toBe(false);
    expect(svc.getSavedSnapshot(realKey)?.sha256).toBe("sha-1");
    expect(svc.getEditRev(realKey)).toBe(1);

    // Release viewer callback acquired before migration -> decrements realKey, read still holds it.
    releaseViewer();
    expect(svc.getSavedSnapshot(realKey)?.sha256).toBe("sha-1");
    expect(svc.getEditRev(realKey)).toBe(1);

    // Release read callback acquired before migration -> all retainers gone on realKey, metadata released!
    endRead();
    expect(svc.getSavedSnapshot(realKey)).toBeUndefined();
    expect(svc.getEditRev(realKey)).toBe(0);
    // Old draft key has no phantom retainers either.
    expect(svc.releaseFileMetadataIfUnused(draftId, paneId)).toBe(true);
  });

  it("M2: rebinds queued save target identity and helpers across draft promotion without spurious mismatch", async () => {
    const svc = createDocumentBuffers();
    const draftId = "new:draft-m2";
    const realId = "local:sess-m2";
    const paneId = "fs:src/m2.ts";
    const draftKey = fileStateKey(draftId, paneId);
    const realKey = fileStateKey(realId, paneId);

    const firstWrite = deferred<{ rel_path: string; sha256: string; size: number }>();
    const secondWrite = deferred<{ rel_path: string; sha256: string; size: number }>();
    const draftSave = vi.fn(() => firstWrite.promise);
    const draftReadLatest = vi.fn(async () => ({
      rel_path: "src/m2.ts",
      content: "disk-draft",
      sha256: "sha-draft",
    }));
    const realWrites: Array<{ content: string; expectedSha256: string | null }> = [];
    const realSave = vi.fn((content: string, expectedSha256: string | null) => {
      realWrites.push({ content, expectedSha256 });
      return secondWrite.promise;
    });
    const realReadLatest = vi.fn(async () => ({
      rel_path: "src/m2.ts",
      content: "disk-real",
      sha256: "sha-real",
    }));
    const onError = vi.fn();

    svc.setFileBuffer(draftKey, {
      content: "v1",
      baseSha256: "sha-0",
      diskContent: "v0",
      dirty: true,
      relPath: "src/m2.ts",
      targetKey: "draft:local\0/tmp/repo",
      save: draftSave,
      readLatest: draftReadLatest,
    });

    // Start save Pass 1 under draftId.
    const p1 = svc.runQueuedSave(draftId, paneId, {
      expectedTargetKey: "draft:local\0/tmp/repo",
      fallbackHelpers: { save: draftSave, readLatest: draftReadLatest },
      onError,
    });
    expect(draftSave).toHaveBeenCalledTimes(1);

    // Promote draft -> real session while Pass 1 is in flight.
    svc.migrateSessionBuffers(draftId, realId);

    // User edits again under the promoted real session and queues Pass 2.
    svc.updateFileBuffer(realKey, (cur) => ({
      ...cur,
      content: "v2",
      dirty: true,
      targetKey: "session:local:sess-m2",
      save: realSave,
      readLatest: realReadLatest,
    }));
    const p2 = svc.runQueuedSave(realId, paneId, {
      expectedTargetKey: "session:local:sess-m2",
      fallbackHelpers: { save: realSave, readLatest: realReadLatest },
      onError,
    });

    // Finish Pass 1 -> Pass 2 runs with realSave and does NOT abort on target mismatch.
    firstWrite.resolve({ rel_path: "src/m2.ts", sha256: "sha-1", size: 2 });
    await Promise.resolve();
    await Promise.resolve();

    expect(onError).not.toHaveBeenCalled();
    expect(realWrites).toEqual([{ content: "v2", expectedSha256: "sha-1" }]);

    secondWrite.resolve({ rel_path: "src/m2.ts", sha256: "sha-2", size: 2 });
    const [o1, o2] = await Promise.all([p1, p2]);
    expect(o1).toBe("saved");
    expect(o2).toBe("saved");
    expect(onError).not.toHaveBeenCalled();
    expect(svc.getSavedSnapshot(realKey)).toMatchObject({
      rel_path: "src/m2.ts",
      content: "v2",
      sha256: "sha-2",
      targetKey: "session:local:sess-m2",
    });
  });

  it("debounces dirty buffer recovery writes under <1s and cleans up on save, discard, and revert", async () => {
    vi.useFakeTimers();
    try {
      const svc = createDocumentBuffers({ recoveryDebounceMs: 300 });
      const writes: Array<{ key: string; snapshot: unknown }> = [];
      svc.setRecoveryWriter(async (key, snapshot) => {
        writes.push({ key, snapshot });
      });

      const key = fileStateKey("local:s1", "fs:notes.md");
      svc.setFileBuffer(key, {
        content: "hello",
        baseSha256: "sha-orig",
        diskContent: "orig",
        dirty: true,
        relPath: "notes.md",
        targetKey: "session:local:s1",
        save: async () => ({ rel_path: "notes.md", sha256: "sha-new", size: 11 }),
      });
      // Rapid second keystroke coalesces into a single debounced write.
      svc.updateFileBuffer(key, (cur) => ({ ...cur, content: "hello world" }));
      expect(writes).toHaveLength(0);
      expect(svc.hasUnpersistedDirtyBuffers()).toBe(true);

      await vi.advanceTimersByTimeAsync(299);
      expect(writes).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(1);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toEqual({
        key,
        snapshot: {
          sessionKey: "local:s1",
          paneId: "fs:notes.md",
          relPath: "notes.md",
          targetKey: "session:local:s1",
          content: "hello world",
          baseSha256: "sha-orig",
        },
      });
      expect(svc.hasUnpersistedDirtyBuffers()).toBe(false);

      // Saving to disk cleans up the recovery snapshot immediately.
      expect(await svc.saveFileBuffer("local:s1", "fs:notes.md")).toBe("saved");
      await Promise.all(svc.getPendingRecoveryWritePromises());
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual({ key, snapshot: null });

      // Explicit revert (clearFileBuffer) cleans up recovery snapshot.
      svc.setFileBuffer(key, {
        content: "temp edit",
        baseSha256: "sha-new",
        diskContent: "hello world",
        dirty: true,
        relPath: "notes.md",
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(writes).toHaveLength(3);
      svc.clearFileBuffer("local:s1", "fs:notes.md");
      await Promise.all(svc.getPendingRecoveryWritePromises());
      expect(writes).toHaveLength(4);
      expect(writes[3]).toEqual({ key, snapshot: null });

      // Explicit discardAllDirtyBuffers cleans up all recovery snapshots.
      const k2 = fileStateKey("local:s1", "fs:other.md");
      svc.setFileBuffer(k2, {
        content: "unsaved 2",
        baseSha256: "sha-o",
        diskContent: "o",
        dirty: true,
        relPath: "other.md",
      });
      await vi.advanceTimersByTimeAsync(300);
      expect(writes).toHaveLength(5);
      svc.discardAllDirtyBuffers();
      await Promise.all(svc.getPendingRecoveryWritePromises());
      expect(writes).toHaveLength(6);
      expect(writes[5]).toEqual({ key: k2, snapshot: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it("hydrates persisted dirty buffers with original baseSha256 intact and preserves CAS conflict protection", async () => {
    const svc = createDocumentBuffers();
    const writes: Array<{ key: string; snapshot: unknown }> = [];
    svc.setRecoveryWriter(async (key, snapshot) => {
      writes.push({ key, snapshot });
    });

    const key = fileStateKey("local:s1", "fs:plan.md");
    svc.hydrateDirtyBuffers({
      [key]: {
        sessionKey: "local:s1",
        paneId: "fs:plan.md",
        relPath: "plan.md",
        targetKey: "session:local:s1",
        content: "recovered local edits",
        baseSha256: "sha-before-close",
      },
    });

    // Hydration must restore dirty state without issuing a redundant write back to Rust.
    expect(writes).toHaveLength(0);
    const hydrated = svc.getFileBuffer(key);
    expect(hydrated).toMatchObject({
      content: "recovered local edits",
      baseSha256: "sha-before-close",
      dirty: true,
      relPath: "plan.md",
      targetKey: "session:local:s1",
      hydrated: true,
    });
    expect(svc.isTabDirty("local:s1", "fs:plan.md")).toBe(true);

    // Saving against a file modified on disk while closed uses original baseSha256 and triggers CAS conflict!
    let sentExpectedSha: string | null | undefined;
    const outcome = await svc.runQueuedSave("local:s1", "fs:plan.md", {
      expectedTargetKey: "session:local:s1",
      fallbackHelpers: {
        save: async (_content, expectedSha) => {
          sentExpectedSha = expectedSha;
          throw new RpcCallError({
            code: "file_conflict",
            message: "File changed on disk",
            http_status: 409,
          });
        },
        readLatest: async () => ({
          rel_path: "plan.md",
          content: "modified while closed",
          sha256: "sha-on-disk-now",
          size: 21,
        }),
      },
    });

    expect(sentExpectedSha).toBe("sha-before-close");
    expect(outcome).toBe("conflict");
    expect(svc.getFileBuffer(key)?.conflict).toEqual({
      diskContent: "modified while closed",
      currentHash: "sha-on-disk-now",
      deleted: false,
    });
  });

  it("flushes pending recovery writes synchronously and tracks/retries I/O failures", async () => {
    vi.useFakeTimers();
    try {
      const svc = createDocumentBuffers({ recoveryDebounceMs: 400 });
      let shouldFail = true;
      const attempts: string[] = [];
      svc.setRecoveryWriter(async (_key, snapshot) => {
        attempts.push(snapshot ? snapshot.content : "DELETE");
        if (shouldFail) throw new Error("ENOSPC: disk full");
      });

      const key = fileStateKey("local:s1", "fs:fail.txt");
      svc.setFileBuffer(key, {
        content: "must survive",
        baseSha256: "sha-0",
        diskContent: "orig",
        dirty: true,
        relPath: "fail.txt",
      });

      expect(svc.flushPendingRecoveryWrites()).toBe(1);
      await Promise.all(svc.getPendingRecoveryWritePromises());
      expect(attempts).toEqual(["must survive"]);
      expect(svc.hasRecoveryWriteFailures()).toBe(true);
      expect(svc.getRecoveryWriteFailures()[0]?.error).toContain("ENOSPC");

      shouldFail = false;
      await Promise.all(svc.retryFailedRecoveryWrites());
      expect(attempts).toEqual(["must survive", "must survive"]);
      expect(svc.hasRecoveryWriteFailures()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards a successful snapshot after a newer queued write fails", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:notes.txt");
    const first = deferred<void>();
    const writes: (string | null)[] = [];
    svc.setRecoveryWriter(async (_, snapshot) => {
      writes.push(snapshot?.content ?? null);
      if (snapshot?.content === "A") await first.promise;
      if (snapshot?.content === "B") throw Error("disk full");
    });
    for (const content of ["A", "B"]) {
      svc.setFileBuffer(key, {
        content,
        baseSha256: "sha-0",
        diskContent: "orig",
        dirty: true,
        relPath: "notes.txt",
      });
      svc.flushPendingRecoveryWrites();
      await Promise.resolve();
      expect(writes).toEqual(["A"]);
    }
    first.resolve();
    await Promise.all(svc.getPendingRecoveryWritePromises());
    expect(svc.getPendingRecoveryWritePromises()).toHaveLength(0);
    expect(svc.hasRecoveryWriteFailures()).toBe(true);

    svc.discardAllDirtyBuffers();
    await Promise.all(svc.getPendingRecoveryWritePromises());
    expect(writes).toEqual(["A", "B", null]);
    expect(svc.hasRecoveryWriteFailures()).toBe(false);
  });

  it("retains source recovery snapshot across failed migration until destination write succeeds", async () => {
    const svc = createDocumentBuffers({ recoveryDebounceMs: 10 });
    const draftId = "new:draft-mig";
    const realId = "local:real-mig";
    const oldKey = fileStateKey(draftId, "fs:app.ts");
    const newKey = fileStateKey(realId, "fs:app.ts");

    const disk = new Map<string, string>();
    const log: string[] = [];
    let failDest = true;
    svc.setRecoveryWriter(async (key, snapshot) => {
      log.push(`${snapshot ? "PUT" : "DEL"}:${key}`);
      if (key === newKey && snapshot && failDest) {
        throw new Error("dest write failed");
      }
      if (snapshot === null) {
        disk.delete(key);
      } else {
        disk.set(key, snapshot.content);
      }
    });

    // 1. Persist initial dirty buffer on draft session.
    svc.setFileBuffer(oldKey, {
      content: "draft edit",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "app.ts",
    });
    svc.flushPendingRecoveryWrites();
    await Promise.all(svc.getPendingRecoveryWritePromises());
    expect(disk.get(oldKey)).toBe("draft edit");

    // 2. Migrate to real session while destination write fails:
    // source snapshot MUST NOT be deleted!
    let settledCalled = 0;
    svc.migrateSessionBuffers(draftId, realId);
    const unsubSettled = svc.onRecoveryMigrationSettled(draftId, () => {
      settledCalled += 1;
    });
    await Promise.all(svc.getPendingRecoveryWritePromises());

    expect(svc.hasRecoveryWriteFailures()).toBe(true);
    expect(svc.hasPendingRecoveryMigrationFrom(draftId)).toBe(true);
    expect(disk.get(oldKey)).toBe("draft edit");
    expect(disk.has(newKey)).toBe(false);
    expect(settledCalled).toBe(0);

    // 3. Retry destination write after storage recovers:
    // destination persists FIRST, then source is deleted and settled callback fires.
    failDest = false;
    await Promise.all(svc.retryFailedRecoveryWrites());
    await Promise.all(svc.getPendingRecoveryWritePromises());

    expect(svc.hasRecoveryWriteFailures()).toBe(false);
    expect(svc.hasPendingRecoveryMigrationFrom(draftId)).toBe(false);
    expect(disk.get(newKey)).toBe("draft edit");
    expect(disk.has(oldKey)).toBe(false);
    expect(settledCalled).toBe(1);
    expect(log).toEqual([
      `PUT:${oldKey}`,
      `PUT:${newKey}`,
      `PUT:${newKey}`,
      `DEL:${oldKey}`,
    ]);
    unsubSettled();
  });

  it("tracks pending recovery deletions and surfaces deletion failures on discardAllDirtyBuffers", async () => {
    const svc = createDocumentBuffers({ recoveryDebounceMs: 10 });
    const key = fileStateKey("local:s1", "fs:discard.txt");
    let failDelete = true;
    let releaseDelete: (() => void) | null = null;
    const disk = new Map<string, string>();

    svc.setRecoveryWriter(async (k, snapshot) => {
      if (snapshot !== null) {
        disk.set(k, snapshot.content);
        return;
      }
      await new Promise<void>((resolve, reject) => {
        releaseDelete = () => {
          if (failDelete) {
            reject(new Error("EIO: delete failed"));
          } else {
            disk.delete(k);
            resolve();
          }
        };
      });
    });

    svc.setFileBuffer(key, {
      content: "persisted edit",
      baseSha256: "sha-0",
      diskContent: "orig",
      dirty: true,
      relPath: "discard.txt",
    });
    svc.flushPendingRecoveryWrites();
    await Promise.all(svc.getPendingRecoveryWritePromises());
    expect(disk.get(key)).toBe("persisted edit");

    // Discard schedules async deletion tracked in getPendingRecoveryDeletionPromises().
    svc.discardAllDirtyBuffers();
    expect(svc.getPendingRecoveryDeletionPromises().length).toBe(1);
    await Promise.resolve();

    // Fail the deletion: failure is recorded and persistedKeys is preserved for retry.
    releaseDelete!();
    releaseDelete = null;
    await Promise.all(svc.getPendingRecoveryDeletionPromises());
    expect(svc.getRecoveryDeletionFailures()).toHaveLength(1);
    expect(svc.getRecoveryDeletionFailures()[0]?.error).toContain("delete failed");
    expect(disk.get(key)).toBe("persisted edit");

    // Retrying discardAllDirtyBuffers re-schedules deletion and clears disk on success.
    failDelete = false;
    svc.discardAllDirtyBuffers();
    expect(svc.getPendingRecoveryDeletionPromises().length).toBe(1);
    await Promise.resolve();
    releaseDelete!();
    await Promise.all(svc.getPendingRecoveryDeletionPromises());
    expect(svc.getRecoveryDeletionFailures()).toHaveLength(0);
    expect(disk.has(key)).toBe(false);
  });

  it("notifies subscribeDirtySession when a dirty buffer is recorded", () => {
    const svc = createDocumentBuffers({ recoveryDebounceMs: 100 });
    const sessions: string[] = [];
    const unsub = svc.subscribeDirtySession((s) => sessions.push(s));
    const key = fileStateKey("new:draft-sub", "fs:notes.md");

    svc.setFileBuffer(key, {
      content: "hello",
      baseSha256: "sha-0",
      diskContent: "",
      dirty: true,
      relPath: "notes.md",
    });

    expect(sessions).toEqual(["new:draft-sub"]);
    unsub();
  });

  it("distinguishes dirty files with identical basenames while deduplicating normalized paths across registries", () => {
    const svc = createDocumentBuffers();
    const session = "local:s1";

    svc.setFileBuffer(fileStateKey(session, "fs:src/index.ts"), {
      content: "export const a = 1;",
      baseSha256: "sha-0",
      diskContent: "",
      dirty: true,
      relPath: "src/index.ts",
    });
    // Same buffer also marked in dirtyFiles under unprefixed and prefixed keys.
    svc.setFileDirty(fileStateKey(session, "src/index.ts"), true);
    svc.setFileDirty(fileStateKey(session, "fs:src/index.ts"), true);

    expect(svc.getDirtyFileKeysForSession(session)).toEqual(["src/index.ts"]);
    expect(svc.getDirtyFilesForSession(session)).toEqual(["index.ts"]);

    // Dirties a second file with the same basename in another directory.
    svc.setFileDirty(fileStateKey(session, "fs:tests/index.ts"), true);

    expect(svc.getDirtyFileKeysForSession(session)).toEqual([
      "src/index.ts",
      "tests/index.ts",
    ]);
    expect(svc.getDirtyFilesForSession(session)).toEqual([
      "index.ts",
      "index.ts",
    ]);
  });

  it("preserves literal fs:-prefixed filenames as distinct dirty keys from unprefixed ones", () => {
    const svc = createDocumentBuffers();
    const session = "local:s1";

    svc.setFileBuffer(fileStateKey(session, "fs:plan.ts"), {
      content: "plain",
      baseSha256: "sha-0",
      diskContent: "",
      dirty: true,
      relPath: "plan.ts",
    });
    svc.setFileBuffer(fileStateKey(session, "fs:fs:plan.ts"), {
      content: "literal fs prefix",
      baseSha256: "sha-1",
      diskContent: "",
      dirty: true,
      relPath: "fs:plan.ts",
    });

    expect(svc.getDirtyFileKeysForSession(session)).toEqual([
      "plan.ts",
      "fs:plan.ts",
    ]);
    expect(svc.getDirtyFilesForSession(session)).toEqual([
      "plan.ts",
      "fs:plan.ts",
    ]);

    // Pane ID decoding in dirtyFiles also strips only one fs: pane marker.
    svc.setFileDirty(fileStateKey(session, "fs:fs:plan.ts"), true);
    expect(svc.getDirtyFileKeysForSession(session)).toEqual([
      "plan.ts",
      "fs:plan.ts",
    ]);
  });
});

describe("FileViewer word-wrap preferences", () => {
  it("defaults word wrap ON for Markdown and OFF for code, and persists toggles independently", () => {
    localStorage.clear();
    expect(loadWordWrapPref(true)).toBe(true);
    expect(loadWordWrapPref(false)).toBe(false);

    saveWordWrapPref(true, false);
    expect(loadWordWrapPref(true)).toBe(false);
    expect(loadWordWrapPref(false)).toBe(false);

    saveWordWrapPref(false, true);
    expect(loadWordWrapPref(true)).toBe(false);
    expect(loadWordWrapPref(false)).toBe(true);

    localStorage.setItem(wordWrapPrefKey(true), "{corrupt");
    expect(loadWordWrapPref(true)).toBe(true);
  });
});
