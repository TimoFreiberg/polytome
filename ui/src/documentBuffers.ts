import { batch, createSignal, untrack } from "solid-js";
import { RpcCallError, isConflictRpcError } from "./transport";

export type SavedDiskSnapshot = {
  rel_path: string;
  content: string;
  sha256: string;
  size: number;
  seq: number;
};

export type SaveConflictState = {
  diskContent: string;
  currentHash: string | null;
  deleted?: boolean;
};

export type FileBufferEntry = {
  content: string;
  baseSha256: string;
  diskContent: string;
  dirty: boolean;
  relPath: string;
  editRev?: number;
  conflict?: SaveConflictState;
  saveError?: string;
  save?: (
    content: string,
    expectedSha256: string | null,
  ) => Promise<{ rel_path: string; sha256: string; size: number }>;
  readLatest?: () => Promise<{
    rel_path?: string;
    content: string;
    sha256: string;
    size?: number;
  } | null>;
};

export interface DirtyBufferSummary {
  key: string;
  sessionKey: string;
  paneId: string;
  relPath: string;
  title: string;
}

export type SaveOutcome = "saved" | "conflict" | "error";

export interface SaveAllResult {
  saved: number;
  failed: Array<{
    sessionKey: string;
    paneId: string;
    title: string;
    reason: "conflict" | "error";
  }>;
}

export type QueuedSaveOpts = {
  expectedSha256?: string | null;
  hasExpectedSha256?: boolean;
  fallbackContent?: string;
  fallbackBaseSha256?: string | null;
  fallbackRelPath?: string;
  fallbackHelpers?: {
    save: NonNullable<FileBufferEntry["save"]>;
    readLatest: NonNullable<FileBufferEntry["readLatest"]>;
  };
  onConflict?: () => void;
  onError?: (message: string) => void;
};

type BufferSaveQueue = {
  promise: Promise<SaveOutcome>;
  saveAgain: boolean;
  hasNextExpectedSha256: boolean;
  nextExpectedSha256: string | null;
};

type PendingWriteRecord = {
  content: string;
};

export const fileStateKey = (sessionKey: string, paneOrPath: string) =>
  `${sessionKey}\0${paneOrPath}`;

export interface DocumentBuffersService {
  getFileBuffer: (key: string) => FileBufferEntry | undefined;
  setFileBuffer: (key: string, entry: FileBufferEntry) => void;
  updateFileBuffer: (
    key: string,
    updater: (cur: FileBufferEntry) => FileBufferEntry | null,
  ) => void;
  getSavedSnapshot: (key: string) => SavedDiskSnapshot | undefined;
  clearSavedSnapshot: (key: string) => void;
  getEditRev: (key: string) => number;
  bumpEditRev: (key: string) => number;
  isFileSaving: (key: string) => boolean;
  hasActiveSave: (key: string) => boolean;
  hasPendingWriteContent: (key: string, content: string) => boolean;
  isFileDirty: (key: string) => boolean;
  setFileDirty: (key: string, dirty: boolean) => void;
  isTabDirty: (sessionKey: string, paneId: string) => boolean;
  getDirtyFilesForSession: (sessionKey: string) => string[];
  getAllDirtyBuffers: () => DirtyBufferSummary[];
  getDirtyBufferCount: () => number;
  hasAnyDirtyBuffers: () => boolean;
  subscribeDirtyCount: (listener: (count: number) => void) => () => void;
  saveAllDirtyBuffers: () => Promise<SaveAllResult>;
  discardAllDirtyBuffers: () => void;
  clearFileBuffer: (sessionKey: string, paneId: string) => void;
  clearSessionFileBuffers: (sessionKey: string) => void;
  runQueuedSave: (
    sessionKey: string,
    paneId: string,
    opts?: QueuedSaveOpts,
  ) => Promise<SaveOutcome>;
  saveFileBuffer: (sessionKey: string, paneId: string) => Promise<SaveOutcome>;
  reset: () => void;
}

export function createDocumentBuffers(): DocumentBuffersService {
  const [dirtyFiles, setDirtyFilesSignal] = createSignal<
    Record<string, boolean>
  >({});
  const [fileBuffers, setFileBuffersSignal] = createSignal<
    Record<string, FileBufferEntry>
  >({});
  const [savingFiles, setSavingFiles] = createSignal<Record<string, boolean>>(
    {},
  );
  const [savedSnapshots, setSavedSnapshots] = createSignal<
    Record<string, SavedDiskSnapshot>
  >({});

  const activeSaves = new Map<string, BufferSaveQueue>();
  const pendingWrites = new Map<string, Set<PendingWriteRecord>>();
  const editRevs = new Map<string, number>();
  const dirtyCountListeners = new Set<(count: number) => void>();
  let lastNotifiedDirtyCount = 0;
  let nextSnapshotSeq = 0;

  function getSavedSnapshot(key: string): SavedDiskSnapshot | undefined {
    return savedSnapshots()[key];
  }

  function recordSavedSnapshot(
    key: string,
    snapshot: Omit<SavedDiskSnapshot, "seq">,
  ): SavedDiskSnapshot {
    const next: SavedDiskSnapshot = {
      ...snapshot,
      seq: ++nextSnapshotSeq,
    };
    setSavedSnapshots((prev) => ({ ...prev, [key]: next }));
    return next;
  }

  function clearSavedSnapshot(key: string): void {
    setSavedSnapshots((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    });
  }

  function getEditRev(key: string): number {
    return editRevs.get(key) ?? 0;
  }

  function bumpEditRev(key: string): number {
    const next = (editRevs.get(key) ?? 0) + 1;
    editRevs.set(key, next);
    return next;
  }

  function notifyDirtyCountIfChanged(): void {
    if (dirtyCountListeners.size === 0) return;
    const count = untrack(() => getAllDirtyBuffers().length);
    if (count === lastNotifiedDirtyCount) return;
    lastNotifiedDirtyCount = count;
    for (const listener of Array.from(dirtyCountListeners)) {
      listener(count);
    }
  }

  function setDirtyFiles(
    next:
      | Record<string, boolean>
      | ((prev: Record<string, boolean>) => Record<string, boolean>),
  ): void {
    setDirtyFilesSignal(next);
    notifyDirtyCountIfChanged();
  }

  function setFileBuffers(
    next:
      | Record<string, FileBufferEntry>
      | ((
          prev: Record<string, FileBufferEntry>,
        ) => Record<string, FileBufferEntry>),
  ): void {
    setFileBuffersSignal(next);
    notifyDirtyCountIfChanged();
  }

  function setFileSaving(key: string, saving: boolean): void {
    setSavingFiles((prev) => {
      if (!!prev[key] === saving) return prev;
      if (!saving) {
        const { [key]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: true };
    });
  }

  function isFileSaving(key: string): boolean {
    return !!savingFiles()[key];
  }

  function hasActiveSave(key: string): boolean {
    return activeSaves.has(key);
  }

  function addPendingWrite(key: string, content: string): PendingWriteRecord {
    let set = pendingWrites.get(key);
    if (!set) {
      set = new Set();
      pendingWrites.set(key, set);
    }
    const rec: PendingWriteRecord = { content };
    set.add(rec);
    return rec;
  }

  function removePendingWrite(key: string, rec: PendingWriteRecord): void {
    const set = pendingWrites.get(key);
    if (!set?.has(rec)) return;
    set.delete(rec);
    if (set.size === 0) pendingWrites.delete(key);
  }

  function hasPendingWriteContent(key: string, content: string): boolean {
    const set = pendingWrites.get(key);
    if (!set) return false;
    for (const rec of set) {
      if (rec.content === content) return true;
    }
    return false;
  }

  function clearPendingWritesForPrefix(prefix: string): void {
    for (const k of pendingWrites.keys()) {
      if (k.startsWith(prefix)) pendingWrites.delete(k);
    }
  }

  function getFileBuffer(key: string): FileBufferEntry | undefined {
    return fileBuffers()[key];
  }

  function setFileBuffer(key: string, entry: FileBufferEntry): void {
    setFileBuffers((prev) => ({ ...prev, [key]: entry }));
  }

  function updateFileBuffer(
    key: string,
    updater: (cur: FileBufferEntry) => FileBufferEntry | null,
  ): void {
    setFileBuffers((prev) => {
      const cur = prev[key];
      if (!cur) return prev;
      const next = updater(cur);
      if (next === cur) return prev;
      if (next === null) {
        const { [key]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: next };
    });
  }

  function isFileDirty(key: string): boolean {
    const entry = fileBuffers()[key];
    return !!entry?.dirty || !!entry?.conflict || !!dirtyFiles()[key];
  }

  function setFileDirty(key: string, dirty: boolean): void {
    setDirtyFiles((prev) => {
      if (!!prev[key] === dirty) return prev;
      if (!dirty) {
        const { [key]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: true };
    });
  }

  function isTabDirty(sessionKey: string, paneId: string): boolean {
    if (isFileDirty(fileStateKey(sessionKey, paneId))) return true;
    if (paneId.startsWith("fs:")) {
      const rel = paneId.slice(3);
      return isFileDirty(fileStateKey(sessionKey, rel)) || isFileDirty(rel);
    }
    return false;
  }

  function getDirtyFilesForSession(sessionKey: string): string[] {
    const prefix = `${sessionKey}\0`;
    const names = new Set<string>();
    for (const [key, entry] of Object.entries(fileBuffers())) {
      if (key.startsWith(prefix) && (entry.dirty || !!entry.conflict)) {
        names.add(entry.relPath.split("/").at(-1) || entry.relPath);
      }
    }
    for (const [key, dirty] of Object.entries(dirtyFiles())) {
      if (dirty && key.startsWith(prefix)) {
        const rest = key.slice(prefix.length).replace(/^fs:/, "");
        names.add(rest.split("/").at(-1) || rest);
      }
    }
    return [...names];
  }

  function getAllDirtyBuffers(): DirtyBufferSummary[] {
    const seen = new Map<string, DirtyBufferSummary>();
    for (const [key, entry] of Object.entries(fileBuffers())) {
      if (!entry.dirty && !entry.conflict) continue;
      const sep = key.indexOf("\0");
      if (sep <= 0) continue;
      const sessionKey = key.slice(0, sep);
      const paneId = key.slice(sep + 1);
      const relPath = entry.relPath || paneId.replace(/^fs:/, "");
      seen.set(key, {
        key,
        sessionKey,
        paneId,
        relPath,
        title: relPath.split("/").at(-1) || relPath,
      });
    }
    for (const [key, dirty] of Object.entries(dirtyFiles())) {
      if (!dirty || seen.has(key)) continue;
      const sep = key.indexOf("\0");
      const sessionKey = sep > 0 ? key.slice(0, sep) : "";
      const paneId = sep > 0 ? key.slice(sep + 1) : key;
      const relPath = paneId.replace(/^fs:/, "");
      seen.set(key, {
        key,
        sessionKey,
        paneId,
        relPath,
        title: relPath.split("/").at(-1) || relPath,
      });
    }
    return [...seen.values()];
  }

  function getDirtyBufferCount(): number {
    return getAllDirtyBuffers().length;
  }

  function hasAnyDirtyBuffers(): boolean {
    for (const entry of Object.values(fileBuffers())) {
      if (entry.dirty || !!entry.conflict) return true;
    }
    for (const dirty of Object.values(dirtyFiles())) {
      if (dirty) return true;
    }
    return false;
  }

  function subscribeDirtyCount(listener: (count: number) => void): () => void {
    if (dirtyCountListeners.size === 0) {
      lastNotifiedDirtyCount = untrack(() => getAllDirtyBuffers().length);
    }
    dirtyCountListeners.add(listener);
    return () => {
      dirtyCountListeners.delete(listener);
    };
  }

  function clearFileBuffer(sessionKey: string, paneId: string): void {
    const key = fileStateKey(sessionKey, paneId);
    setFileBuffers((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    });
    setFileDirty(key, false);
    if (paneId.startsWith("fs:")) {
      const rel = paneId.slice(3);
      setFileDirty(fileStateKey(sessionKey, rel), false);
      setFileDirty(rel, false);
    }
  }

  function clearSessionFileBuffers(sessionKey: string): void {
    const prefix = `${sessionKey}\0`;
    setFileBuffers((prev) => {
      let changed = false;
      const next: Record<string, FileBufferEntry> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setDirtyFiles((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setSavingFiles((prev) => {
      let changed = false;
      const next: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    setSavedSnapshots((prev) => {
      let changed = false;
      const next: Record<string, SavedDiskSnapshot> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (k.startsWith(prefix)) changed = true;
        else next[k] = v;
      }
      return changed ? next : prev;
    });
    for (const k of activeSaves.keys()) {
      if (k.startsWith(prefix)) activeSaves.delete(k);
    }
    for (const k of editRevs.keys()) {
      if (k.startsWith(prefix)) editRevs.delete(k);
    }
    clearPendingWritesForPrefix(prefix);
  }

  function discardAllDirtyBuffers(): void {
    activeSaves.clear();
    pendingWrites.clear();
    editRevs.clear();
    setSavingFiles({});
    setSavedSnapshots({});
    setFileBuffers({});
    setDirtyFiles({});
  }

  function applySavedToBuffer(
    sessionKey: string,
    paneId: string,
    key: string,
    writtenContent: string,
    savedSha256: string,
  ): void {
    const cur = untrack(() => fileBuffers()[key]);
    if (!cur || cur.content === writtenContent) {
      clearFileBuffer(sessionKey, paneId);
      return;
    }
    setFileBuffers((prev) => {
      const live = prev[key];
      if (!live) return prev;
      const { conflict: _c, saveError: _e, ...rest } = live;
      return {
        ...prev,
        [key]: {
          ...rest,
          baseSha256: savedSha256,
          diskContent: writtenContent,
          dirty: live.content !== writtenContent,
        },
      };
    });
  }

  function runQueuedSave(
    sessionKey: string,
    paneId: string,
    opts?: QueuedSaveOpts,
  ): Promise<SaveOutcome> {
    const key = fileStateKey(sessionKey, paneId);
    const existing = activeSaves.get(key);
    if (existing) {
      existing.saveAgain = true;
      if (opts?.hasExpectedSha256) {
        existing.hasNextExpectedSha256 = true;
        existing.nextExpectedSha256 = opts.expectedSha256 ?? null;
      }
      return existing.promise;
    }

    const queue: BufferSaveQueue = {
      promise: Promise.resolve("saved"),
      saveAgain: false,
      hasNextExpectedSha256: false,
      nextExpectedSha256: null,
    };

    const run = async (): Promise<SaveOutcome> => {
      setFileSaving(key, true);
      let lastOutcome: SaveOutcome = "saved";
      let firstPass = true;
      let useExplicitExpected = !!opts?.hasExpectedSha256;
      let explicitExpected: string | null = opts?.expectedSha256 ?? null;

      try {
        while (true) {
          const entry = untrack(() => fileBuffers()[key]);
          let writtenContent: string;
          let expectedSha256: string | null;
          let saveFn: FileBufferEntry["save"];
          let readLatestFn: FileBufferEntry["readLatest"];
          let relPath: string;

          if (entry) {
            if (!entry.dirty && !entry.conflict && !useExplicitExpected) {
              clearFileBuffer(sessionKey, paneId);
              lastOutcome = "saved";
              break;
            }
            writtenContent = entry.content;
            expectedSha256 = useExplicitExpected
              ? explicitExpected
              : entry.baseSha256;
            saveFn = entry.save ?? opts?.fallbackHelpers?.save;
            readLatestFn = entry.readLatest ?? opts?.fallbackHelpers?.readLatest;
            relPath = entry.relPath;
          } else if (firstPass && opts?.fallbackHelpers) {
            writtenContent = opts.fallbackContent ?? "";
            expectedSha256 = useExplicitExpected
              ? explicitExpected
              : (opts.fallbackBaseSha256 ?? null);
            saveFn = opts.fallbackHelpers.save;
            readLatestFn = opts.fallbackHelpers.readLatest;
            relPath = opts.fallbackRelPath ?? "";
          } else {
            if (firstPass) clearFileBuffer(sessionKey, paneId);
            lastOutcome = "saved";
            break;
          }

          firstPass = false;
          useExplicitExpected = false;
          explicitExpected = null;

          if (!saveFn) {
            clearFileBuffer(sessionKey, paneId);
            lastOutcome = "saved";
            break;
          }

          if (entry?.saveError) {
            setFileBuffers((prev) => {
              const cur = prev[key];
              if (!cur || !cur.saveError) return prev;
              const { saveError: _, ...rest } = cur;
              return { ...prev, [key]: rest };
            });
            opts?.onError?.("");
          }

          const pendingRec = addPendingWrite(key, writtenContent);
          try {
            const res = await saveFn(writtenContent, expectedSha256);
            if (activeSaves.get(key) !== queue) return lastOutcome;
            batch(() => {
              recordSavedSnapshot(key, {
                rel_path: res.rel_path,
                content: writtenContent,
                sha256: res.sha256,
                size: res.size,
              });
              applySavedToBuffer(
                sessionKey,
                paneId,
                key,
                writtenContent,
                res.sha256,
              );
            });
            lastOutcome = "saved";
          } catch (err) {
            removePendingWrite(key, pendingRec);
            if (activeSaves.get(key) !== queue) return lastOutcome;
            if (isConflictRpcError(err)) {
              let latest: {
                rel_path?: string;
                content: string;
                sha256: string;
                size?: number;
              } | null = null;
              let deletedOnDisk = false;
              let readError: unknown = null;
              if (readLatestFn) {
                try {
                  latest = (await readLatestFn()) ?? null;
                } catch (readErr) {
                  if (
                    readErr instanceof RpcCallError &&
                    readErr.code === "not_found"
                  ) {
                    deletedOnDisk = true;
                  } else {
                    readError = readErr;
                  }
                }
              }
              if (activeSaves.get(key) !== queue) return lastOutcome;
              if (latest && latest.content === writtenContent) {
                const adoptedSize =
                  latest.size ??
                  new TextEncoder().encode(latest.content).byteLength;
                batch(() => {
                  recordSavedSnapshot(key, {
                    rel_path: latest.rel_path ?? relPath,
                    content: latest.content,
                    sha256: latest.sha256,
                    size: adoptedSize,
                  });
                  applySavedToBuffer(
                    sessionKey,
                    paneId,
                    key,
                    writtenContent,
                    latest.sha256,
                  );
                });
                lastOutcome = "saved";
              } else if (latest || deletedOnDisk) {
                const conflict: SaveConflictState = latest
                  ? {
                      diskContent: latest.content,
                      currentHash: latest.sha256,
                      deleted: false,
                    }
                  : { diskContent: "", currentHash: null, deleted: true };
                setFileBuffers((prev) => {
                  const cur = prev[key];
                  if (cur) {
                    const { saveError: _, ...rest } = cur;
                    return {
                      ...prev,
                      [key]: { ...rest, dirty: true, conflict },
                    };
                  }
                  return {
                    ...prev,
                    [key]: {
                      content: writtenContent,
                      baseSha256: expectedSha256 ?? "",
                      diskContent: opts?.fallbackContent ?? writtenContent,
                      dirty: true,
                      relPath,
                      conflict,
                      ...(opts?.fallbackHelpers ?? {}),
                    },
                  };
                });
                opts?.onConflict?.();
                lastOutcome = "conflict";
                queue.saveAgain = false;
                break;
              } else {
                const detail =
                  readError instanceof Error && readError.message
                    ? readError.message
                    : readError != null
                      ? String(readError)
                      : "Latest disk state is unavailable";
                const message = `File changed on disk, but could not read latest version: ${detail}`;
                setFileBuffers((prev) => {
                  const cur = prev[key];
                  if (cur) {
                    const { conflict: _, ...rest } = cur;
                    return {
                      ...prev,
                      [key]: { ...rest, dirty: true, saveError: message },
                    };
                  }
                  return {
                    ...prev,
                    [key]: {
                      content: writtenContent,
                      baseSha256: expectedSha256 ?? "",
                      diskContent: opts?.fallbackContent ?? writtenContent,
                      dirty: true,
                      relPath,
                      saveError: message,
                      ...(opts?.fallbackHelpers ?? {}),
                    },
                  };
                });
                opts?.onError?.(message);
                lastOutcome = "error";
                queue.saveAgain = false;
                break;
              }
            } else {
              const message = String(err ?? "Save failed");
              setFileBuffers((prev) => {
                const cur = prev[key];
                if (!cur) return prev;
                return { ...prev, [key]: { ...cur, saveError: message } };
              });
              opts?.onError?.(message);
              lastOutcome = "error";
            }
          } finally {
            removePendingWrite(key, pendingRec);
          }

          if (!queue.saveAgain) break;
          queue.saveAgain = false;
          useExplicitExpected = queue.hasNextExpectedSha256;
          explicitExpected = queue.nextExpectedSha256;
          queue.hasNextExpectedSha256 = false;
          queue.nextExpectedSha256 = null;
        }
        return lastOutcome;
      } finally {
        if (activeSaves.get(key) === queue) {
          activeSaves.delete(key);
          setFileSaving(key, false);
        }
      }
    };

    activeSaves.set(key, queue);
    queue.promise = run();
    return queue.promise;
  }

  async function saveFileBuffer(
    sessionKey: string,
    paneId: string,
  ): Promise<SaveOutcome> {
    return runQueuedSave(sessionKey, paneId);
  }

  async function saveAllDirtyBuffers(): Promise<SaveAllResult> {
    const dirty = getAllDirtyBuffers();
    let saved = 0;
    const failed: SaveAllResult["failed"] = [];
    for (const item of dirty) {
      if (!item.sessionKey) {
        setFileDirty(item.key, false);
        saved += 1;
        continue;
      }
      const outcome = await saveFileBuffer(item.sessionKey, item.paneId);
      if (outcome === "saved") {
        saved += 1;
      } else {
        failed.push({
          sessionKey: item.sessionKey,
          paneId: item.paneId,
          title: item.title,
          reason: outcome,
        });
      }
    }
    return { saved, failed };
  }

  function reset(): void {
    discardAllDirtyBuffers();
    dirtyCountListeners.clear();
    lastNotifiedDirtyCount = 0;
    nextSnapshotSeq = 0;
  }

  return {
    getFileBuffer,
    setFileBuffer,
    updateFileBuffer,
    getSavedSnapshot,
    clearSavedSnapshot,
    getEditRev,
    bumpEditRev,
    isFileSaving,
    hasActiveSave,
    hasPendingWriteContent,
    isFileDirty,
    setFileDirty,
    isTabDirty,
    getDirtyFilesForSession,
    getAllDirtyBuffers,
    getDirtyBufferCount,
    hasAnyDirtyBuffers,
    subscribeDirtyCount,
    saveAllDirtyBuffers,
    discardAllDirtyBuffers,
    clearFileBuffer,
    clearSessionFileBuffers,
    runQueuedSave,
    saveFileBuffer,
    reset,
  };
}

export const documentBuffers = createDocumentBuffers();

export const getFileBuffer = documentBuffers.getFileBuffer;
export const setFileBuffer = documentBuffers.setFileBuffer;
export const updateFileBuffer = documentBuffers.updateFileBuffer;
export const getSavedSnapshot = documentBuffers.getSavedSnapshot;
export const clearSavedSnapshot = documentBuffers.clearSavedSnapshot;
export const getEditRev = documentBuffers.getEditRev;
export const bumpEditRev = documentBuffers.bumpEditRev;
export const isFileSaving = documentBuffers.isFileSaving;
export const hasActiveSave = documentBuffers.hasActiveSave;
export const hasPendingWriteContent = documentBuffers.hasPendingWriteContent;
export const isFileDirty = documentBuffers.isFileDirty;
export const setFileDirty = documentBuffers.setFileDirty;
export const isTabDirty = documentBuffers.isTabDirty;
export const getDirtyFilesForSession = documentBuffers.getDirtyFilesForSession;
export const getAllDirtyBuffers = documentBuffers.getAllDirtyBuffers;
export const getDirtyBufferCount = documentBuffers.getDirtyBufferCount;
export const hasAnyDirtyBuffers = documentBuffers.hasAnyDirtyBuffers;
export const subscribeDirtyCount = documentBuffers.subscribeDirtyCount;
export const saveAllDirtyBuffers = documentBuffers.saveAllDirtyBuffers;
export const discardAllDirtyBuffers = documentBuffers.discardAllDirtyBuffers;
export const clearFileBuffer = documentBuffers.clearFileBuffer;
export const clearSessionFileBuffers = documentBuffers.clearSessionFileBuffers;
export const runQueuedSave = documentBuffers.runQueuedSave;
export const saveFileBuffer = documentBuffers.saveFileBuffer;
export const resetDocumentBuffersForTests = documentBuffers.reset;
