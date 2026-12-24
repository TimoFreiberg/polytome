import { describe, expect, it, vi } from "vitest";
import {
  createDocumentBuffers,
  fileStateKey,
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
  it("serializes concurrent saves and re-runs once when edits arrive mid-save", async () => {
    const svc = createDocumentBuffers();
    const key = fileStateKey("local:s1", "fs:notes.txt");
    const firstWrite = deferred<{ rel_path: string; sha256: string; size: number }>();
    const secondWrite = deferred<{ rel_path: string; sha256: string; size: number }>();
    const writes: Array<{ content: string; expectedSha256: string | null }> = [];
    const onSaved = vi.fn();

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
      onSaved,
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
    expect(onSaved).toHaveBeenCalledTimes(2);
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
    const onSaved = vi.fn();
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
      onSaved,
    });

    expect(await svc.saveFileBuffer("local:s1", "fs:b.txt")).toBe("saved");
    expect(onSaved).toHaveBeenCalledWith({
      rel_path: "b.txt",
      content: "same content",
      sha256: "sha-same",
      size: 12,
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
});
