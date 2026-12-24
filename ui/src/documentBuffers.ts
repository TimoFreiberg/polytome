import { batch, createSignal, untrack } from "solid-js";
import { RpcCallError, isConflictRpcError } from "./transport";

export type SavedDiskSnapshot = {
  rel_path: string;
  content: string;
  sha256: string;
  size: number;
  seq: number;
  targetKey?: string;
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
  targetKey?: string;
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
  expectedTargetKey?: string;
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
  sessionKey: string;
  paneId: string;
  key: string;
  promise: Promise<SaveOutcome>;
  saveAgain: boolean;
  hasNextExpectedSha256: boolean;
  nextExpectedSha256: string | null;
  expectedTargetKey?: string;
  fallbackContent?: string;
  fallbackBaseSha256?: string | null;
  fallbackRelPath?: string;
  fallbackHelpers?: QueuedSaveOpts["fallbackHelpers"];
  onConflict?: () => void;
  onError?: (message: string) => void;
};

type OwnershipHandle = {
  key: string;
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
  hasSessionDirtyOrSavingBuffers: (sessionKey: string) => boolean;
  getAllDirtyBuffers: () => DirtyBufferSummary[];
  getDirtyBufferCount: () => number;
  hasAnyDirtyBuffers: () => boolean;
  subscribeDirtyCount: (listener: (count: number) => void) => () => void;
  saveAllDirtyBuffers: () => Promise<SaveAllResult>;
  discardAllDirtyBuffers: () => void;
  clearFileBuffer: (sessionKey: string, paneId: string) => void;
  clearSessionFileBuffers: (sessionKey: string) => void;
  migrateSessionBuffers: (fromSessionId: string, toSessionId: string) => void;
  retainFileViewer: (key: string) => () => void;
  beginFileRead: (key: string) => () => void;
  releaseFileMetadataIfUnused: (sessionKey: string, paneId: string) => boolean;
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
  const activeViewers = new Map<string, Set<OwnershipHandle>>();
  const activeReads = new Map<string, Set<OwnershipHandle>>();
  const releasePending = new Set<string>();
  const dirtyCountListeners = new Set<(count: number) => void>();
  let lastNotifiedDirtyCount = 0;
  let nextSnapshotSeq = 0;

  function canReleaseFileMetadata(key: string): boolean {
    if ((activeViewers.get(key)?.size ?? 0) > 0) return false;
    if ((activeReads.get(key)?.size ?? 0) > 0) return false;
    if (activeSaves.has(key)) return false;
    if (pendingWrites.has(key)) return false;
    if (untrack(() => !!savingFiles()[key])) return false;
    if (untrack(() => !!fileBuffers()[key] || !!dirtyFiles()[key])) return false;
    return true;
  }

  function tryReleaseFileMetadata(key: string): boolean {
    if (!canReleaseFileMetadata(key)) return false;
    releasePending.delete(key);
    clearSavedSnapshot(key);
    editRevs.delete(key);
    return true;
  }

  function retainFileViewer(key: string): () => void {
    releasePending.delete(key);
    const handle: OwnershipHandle = { key };
    let set = activeViewers.get(key);
    if (!set) {
      set = new Set();
      activeViewers.set(key, set);
    }
    set.add(handle);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const curKey = handle.key;
      const curSet = activeViewers.get(curKey);
      if (!curSet) return;
      curSet.delete(handle);
      if (curSet.size === 0) {
        activeViewers.delete(curKey);
        if (releasePending.has(curKey)) {
          tryReleaseFileMetadata(curKey);
        }
      }
    };
  }

  function beginFileRead(key: string): () => void {
    const handle: OwnershipHandle = { key };
    let set = activeReads.get(key);
    if (!set) {
      set = new Set();
      activeReads.set(key, set);
    }
    set.add(handle);
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      const curKey = handle.key;
      const curSet = activeReads.get(curKey);
      if (!curSet) return;
      curSet.delete(handle);
      if (curSet.size === 0) {
        activeReads.delete(curKey);
        if (releasePending.has(curKey)) {
          tryReleaseFileMetadata(curKey);
        }
      }
    };
  }

  function releaseFileMetadataIfUnused(
    sessionKey: string,
    paneId: string,
  ): boolean {
    const key = fileStateKey(sessionKey, paneId);
    if (tryReleaseFileMetadata(key)) return true;
    releasePending.add(key);
    return false;
  }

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
    releasePending.delete(key);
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
    releasePending.delete(key);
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

  function hasSessionDirtyOrSavingBuffers(sessionKey: string): boolean {
    const prefix = `${sessionKey}\0`;
    for (const [key, entry] of Object.entries(fileBuffers())) {
      if (key.startsWith(prefix) && (entry.dirty || !!entry.conflict)) {
        return true;
      }
    }
    for (const [key, dirty] of Object.entries(dirtyFiles())) {
      if (dirty && key.startsWith(prefix)) return true;
    }
    for (const [key, saving] of Object.entries(savingFiles())) {
      if (saving && key.startsWith(prefix)) return true;
    }
    for (const key of activeSaves.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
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
    for (const k of releasePending) {
      if (k.startsWith(prefix)) releasePending.delete(k);
    }
    clearPendingWritesForPrefix(prefix);
  }

  function migrateSessionBuffers(
    fromSessionId: string,
    toSessionId: string,
  ): void {
    if (!fromSessionId || !toSessionId || fromSessionId === toSessionId) return;
    const fromPrefix = `${fromSessionId}\0`;
    const toPrefix = `${toSessionId}\0`;
    const remap = (k: string) => toPrefix + k.slice(fromPrefix.length);

    batch(() => {
      setFileBuffers((prev) => {
        let changed = false;
        const next: Record<string, FileBufferEntry> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(fromPrefix)) {
            changed = true;
            const { targetKey: _oldTarget, ...rest } = v;
            next[remap(k)] = rest;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
      setDirtyFiles((prev) => {
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(fromPrefix)) {
            changed = true;
            next[remap(k)] = v;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
      setSavingFiles((prev) => {
        let changed = false;
        const next: Record<string, boolean> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(fromPrefix)) {
            changed = true;
            next[remap(k)] = v;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
      setSavedSnapshots((prev) => {
        let changed = false;
        const next: Record<string, SavedDiskSnapshot> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (k.startsWith(fromPrefix)) {
            changed = true;
            const { targetKey: _oldTarget, ...rest } = v;
            next[remap(k)] = rest;
          } else {
            next[k] = v;
          }
        }
        return changed ? next : prev;
      });
    });

    for (const [k, queue] of [...activeSaves.entries()]) {
      if (!k.startsWith(fromPrefix)) continue;
      const nextKey = remap(k);
      activeSaves.delete(k);
      queue.sessionKey = toSessionId;
      queue.key = nextKey;
      queue.expectedTargetKey = undefined;
      queue.fallbackHelpers = undefined;
      activeSaves.set(nextKey, queue);
    }
    for (const [k, set] of [...pendingWrites.entries()]) {
      if (!k.startsWith(fromPrefix)) continue;
      const nextKey = remap(k);
      pendingWrites.delete(k);
      const existing = pendingWrites.get(nextKey);
      if (existing) {
        for (const rec of set) existing.add(rec);
      } else {
        pendingWrites.set(nextKey, set);
      }
    }
    for (const [k, rev] of [...editRevs.entries()]) {
      if (!k.startsWith(fromPrefix)) continue;
      const nextKey = remap(k);
      editRevs.delete(k);
      editRevs.set(nextKey, Math.max(editRevs.get(nextKey) ?? 0, rev));
    }
    for (const [k, handles] of [...activeViewers.entries()]) {
      if (!k.startsWith(fromPrefix)) continue;
      const nextKey = remap(k);
      activeViewers.delete(k);
      let target = activeViewers.get(nextKey);
      if (!target) {
        target = new Set();
        activeViewers.set(nextKey, target);
      }
      for (const handle of handles) {
        handle.key = nextKey;
        target.add(handle);
      }
    }
    for (const [k, handles] of [...activeReads.entries()]) {
      if (!k.startsWith(fromPrefix)) continue;
      const nextKey = remap(k);
      activeReads.delete(k);
      let target = activeReads.get(nextKey);
      if (!target) {
        target = new Set();
        activeReads.set(nextKey, target);
      }
      for (const handle of handles) {
        handle.key = nextKey;
        target.add(handle);
      }
    }
    for (const k of [...releasePending]) {
      if (!k.startsWith(fromPrefix)) continue;
      releasePending.delete(k);
      releasePending.add(remap(k));
    }
  }

  function discardAllDirtyBuffers(): void {
    activeSaves.clear();
    pendingWrites.clear();
    editRevs.clear();
    releasePending.clear();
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
    const initialKey = fileStateKey(sessionKey, paneId);
    const existing = activeSaves.get(initialKey);
    if (existing) {
      existing.saveAgain = true;
      if (opts?.hasExpectedSha256) {
        existing.hasNextExpectedSha256 = true;
        existing.nextExpectedSha256 = opts.expectedSha256 ?? null;
      }
      if (opts?.expectedTargetKey !== undefined) {
        existing.expectedTargetKey = opts.expectedTargetKey;
      }
      if (opts?.fallbackHelpers !== undefined) {
        existing.fallbackHelpers = opts.fallbackHelpers;
      }
      if (opts?.fallbackContent !== undefined) {
        existing.fallbackContent = opts.fallbackContent;
      }
      if (opts?.fallbackBaseSha256 !== undefined) {
        existing.fallbackBaseSha256 = opts.fallbackBaseSha256;
      }
      if (opts?.fallbackRelPath !== undefined) {
        existing.fallbackRelPath = opts.fallbackRelPath;
      }
      if (opts?.onConflict !== undefined) {
        existing.onConflict = opts.onConflict;
      }
      if (opts?.onError !== undefined) {
        existing.onError = opts.onError;
      }
      return existing.promise;
    }

    const queue: BufferSaveQueue = {
      sessionKey,
      paneId,
      key: initialKey,
      promise: Promise.resolve("saved"),
      saveAgain: false,
      hasNextExpectedSha256: false,
      nextExpectedSha256: null,
      expectedTargetKey: opts?.expectedTargetKey,
      fallbackContent: opts?.fallbackContent,
      fallbackBaseSha256: opts?.fallbackBaseSha256,
      fallbackRelPath: opts?.fallbackRelPath,
      fallbackHelpers: opts?.fallbackHelpers,
      onConflict: opts?.onConflict,
      onError: opts?.onError,
    };

    const run = async (): Promise<SaveOutcome> => {
      setFileSaving(queue.key, true);
      let lastOutcome: SaveOutcome = "saved";
      let firstPass = true;
      let useExplicitExpected = !!opts?.hasExpectedSha256;
      let explicitExpected: string | null = opts?.expectedSha256 ?? null;

      try {
        while (true) {
          const curKey = queue.key;
          const curSessionKey = queue.sessionKey;
          const curPaneId = queue.paneId;
          const passExpectedTargetKey = queue.expectedTargetKey;
          const passFallbackHelpers = queue.fallbackHelpers;
          const passFallbackContent = queue.fallbackContent;
          const passFallbackBaseSha256 = queue.fallbackBaseSha256;
          const passFallbackRelPath = queue.fallbackRelPath;
          const passOnConflict = queue.onConflict;
          const passOnError = queue.onError;
          const entry = untrack(() => fileBuffers()[curKey]);
          let writtenContent: string;
          let expectedSha256: string | null;
          let saveFn: FileBufferEntry["save"];
          let readLatestFn: FileBufferEntry["readLatest"];
          let relPath: string;
          let targetKey: string | undefined;

          if (entry) {
            if (
              passExpectedTargetKey &&
              entry.targetKey &&
              entry.targetKey !== passExpectedTargetKey
            ) {
              const message =
                "Save aborted: file buffer belongs to a different project target.";
              passOnError?.(message);
              lastOutcome = "error";
              break;
            }
            if (!entry.dirty && !entry.conflict && !useExplicitExpected) {
              clearFileBuffer(curSessionKey, curPaneId);
              lastOutcome = "saved";
              break;
            }
            writtenContent = entry.content;
            expectedSha256 = useExplicitExpected
              ? explicitExpected
              : entry.baseSha256;
            const preferFallbackHelpers =
              !entry.targetKey && !!passFallbackHelpers;
            saveFn = preferFallbackHelpers
              ? passFallbackHelpers.save
              : (entry.save ?? passFallbackHelpers?.save);
            readLatestFn = preferFallbackHelpers
              ? passFallbackHelpers.readLatest
              : (entry.readLatest ?? passFallbackHelpers?.readLatest);
            relPath = entry.relPath;
            targetKey = entry.targetKey ?? passExpectedTargetKey;
          } else if (firstPass && passFallbackHelpers) {
            writtenContent = passFallbackContent ?? "";
            expectedSha256 = useExplicitExpected
              ? explicitExpected
              : (passFallbackBaseSha256 ?? null);
            saveFn = passFallbackHelpers.save;
            readLatestFn = passFallbackHelpers.readLatest;
            relPath = passFallbackRelPath ?? "";
            targetKey = passExpectedTargetKey;
          } else {
            if (firstPass) clearFileBuffer(curSessionKey, curPaneId);
            lastOutcome = "saved";
            break;
          }

          firstPass = false;
          useExplicitExpected = false;
          explicitExpected = null;

          if (!saveFn) {
            clearFileBuffer(curSessionKey, curPaneId);
            lastOutcome = "saved";
            break;
          }

          if (entry?.saveError) {
            setFileBuffers((prev) => {
              const cur = prev[curKey];
              if (!cur || !cur.saveError) return prev;
              const { saveError: _, ...rest } = cur;
              return { ...prev, [curKey]: rest };
            });
            passOnError?.("");
          }

          const pendingRec = addPendingWrite(curKey, writtenContent);
          try {
            const res = await saveFn(writtenContent, expectedSha256);
            const liveKey = queue.key;
            const liveSessionKey = queue.sessionKey;
            const livePaneId = queue.paneId;
            if (activeSaves.get(liveKey) !== queue) return lastOutcome;
            batch(() => {
              recordSavedSnapshot(liveKey, {
                rel_path: res.rel_path,
                content: writtenContent,
                sha256: res.sha256,
                size: res.size,
                ...(targetKey && liveKey === curKey ? { targetKey } : {}),
              });
              applySavedToBuffer(
                liveSessionKey,
                livePaneId,
                liveKey,
                writtenContent,
                res.sha256,
              );
            });
            lastOutcome = "saved";
          } catch (err) {
            removePendingWrite(queue.key, pendingRec);
            if (queue.key !== curKey) removePendingWrite(curKey, pendingRec);
            const liveKey = queue.key;
            const liveSessionKey = queue.sessionKey;
            const livePaneId = queue.paneId;
            if (activeSaves.get(liveKey) !== queue) return lastOutcome;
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
              const postReadKey = queue.key;
              const postReadSessionKey = queue.sessionKey;
              const postReadPaneId = queue.paneId;
              if (activeSaves.get(postReadKey) !== queue) return lastOutcome;
              if (latest && latest.content === writtenContent) {
                const adoptedSize =
                  latest.size ??
                  new TextEncoder().encode(latest.content).byteLength;
                batch(() => {
                  recordSavedSnapshot(postReadKey, {
                    rel_path: latest.rel_path ?? relPath,
                    content: latest.content,
                    sha256: latest.sha256,
                    size: adoptedSize,
                    ...(targetKey && postReadKey === curKey ? { targetKey } : {}),
                  });
                  applySavedToBuffer(
                    postReadSessionKey,
                    postReadPaneId,
                    postReadKey,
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
                  const cur = prev[postReadKey];
                  if (cur) {
                    const { saveError: _, ...rest } = cur;
                    return {
                      ...prev,
                      [postReadKey]: { ...rest, dirty: true, conflict },
                    };
                  }
                  return {
                    ...prev,
                    [postReadKey]: {
                      content: writtenContent,
                      baseSha256: expectedSha256 ?? "",
                      diskContent: passFallbackContent ?? writtenContent,
                      dirty: true,
                      relPath,
                      ...(targetKey && postReadKey === curKey ? { targetKey } : {}),
                      conflict,
                      ...(postReadKey === curKey && passFallbackHelpers
                        ? passFallbackHelpers
                        : {}),
                    },
                  };
                });
                passOnConflict?.();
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
                  const cur = prev[postReadKey];
                  if (cur) {
                    const { conflict: _, ...rest } = cur;
                    return {
                      ...prev,
                      [postReadKey]: { ...rest, dirty: true, saveError: message },
                    };
                  }
                  return {
                    ...prev,
                    [postReadKey]: {
                      content: writtenContent,
                      baseSha256: expectedSha256 ?? "",
                      diskContent: passFallbackContent ?? writtenContent,
                      dirty: true,
                      relPath,
                      ...(targetKey && postReadKey === curKey ? { targetKey } : {}),
                      saveError: message,
                      ...(postReadKey === curKey && passFallbackHelpers
                        ? passFallbackHelpers
                        : {}),
                    },
                  };
                });
                passOnError?.(message);
                lastOutcome = "error";
                queue.saveAgain = false;
                break;
              }
            } else {
              const message = String(err ?? "Save failed");
              setFileBuffers((prev) => {
                const cur = prev[liveKey];
                if (!cur) return prev;
                return { ...prev, [liveKey]: { ...cur, saveError: message } };
              });
              passOnError?.(message);
              lastOutcome = "error";
            }
          } finally {
            removePendingWrite(queue.key, pendingRec);
            if (queue.key !== curKey) removePendingWrite(curKey, pendingRec);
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
        const finalKey = queue.key;
        if (activeSaves.get(finalKey) === queue) {
          activeSaves.delete(finalKey);
          setFileSaving(finalKey, false);
          if (releasePending.has(finalKey)) {
            tryReleaseFileMetadata(finalKey);
          }
        }
      }
    };

    activeSaves.set(initialKey, queue);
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
    activeViewers.clear();
    activeReads.clear();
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
    hasSessionDirtyOrSavingBuffers,
    getAllDirtyBuffers,
    getDirtyBufferCount,
    hasAnyDirtyBuffers,
    subscribeDirtyCount,
    saveAllDirtyBuffers,
    discardAllDirtyBuffers,
    clearFileBuffer,
    clearSessionFileBuffers,
    migrateSessionBuffers,
    retainFileViewer,
    beginFileRead,
    releaseFileMetadataIfUnused,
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
export const hasSessionDirtyOrSavingBuffers =
  documentBuffers.hasSessionDirtyOrSavingBuffers;
export const getAllDirtyBuffers = documentBuffers.getAllDirtyBuffers;
export const getDirtyBufferCount = documentBuffers.getDirtyBufferCount;
export const hasAnyDirtyBuffers = documentBuffers.hasAnyDirtyBuffers;
export const subscribeDirtyCount = documentBuffers.subscribeDirtyCount;
export const saveAllDirtyBuffers = documentBuffers.saveAllDirtyBuffers;
export const discardAllDirtyBuffers = documentBuffers.discardAllDirtyBuffers;
export const clearFileBuffer = documentBuffers.clearFileBuffer;
export const clearSessionFileBuffers = documentBuffers.clearSessionFileBuffers;
export const migrateSessionBuffers = documentBuffers.migrateSessionBuffers;
export const retainFileViewer = documentBuffers.retainFileViewer;
export const beginFileRead = documentBuffers.beginFileRead;
export const releaseFileMetadataIfUnused =
  documentBuffers.releaseFileMetadataIfUnused;
export const runQueuedSave = documentBuffers.runQueuedSave;
export const saveFileBuffer = documentBuffers.saveFileBuffer;
export const resetDocumentBuffersForTests = documentBuffers.reset;
