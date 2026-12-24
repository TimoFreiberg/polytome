import type { VcsDiffDocument, VcsDiffSpec } from "./bridge-contract";
import { diffComparisonScopeKey } from "./references";

export type DiffFilePathInput = {
  status: string;
  path: string;
  old_path?: string | null;
};

export type DiffTreeNode<TFile = VcsDiffDocument["files"][number]> =
  | {
      kind: "dir";
      id: string;
      name: string;
      children: DiffTreeNode<TFile>[];
      fileCount: number;
    }
  | {
      kind: "file";
      id: string;
      name: string;
      file: TFile;
    };

export type DiffVisibleTreeRow =
  | {
      kind: "dir";
      key: string;
      id: string;
      name: string;
      depth: number;
      parentKey: string | null;
      expanded: boolean;
      hasChildren: boolean;
    }
  | {
      kind: "file";
      key: string;
      path: string;
      name: string;
      depth: number;
      parentKey: string | null;
    };

export interface ActiveDiffHunkTarget {
  filePath: string;
  hunkKey: string;
}

export interface DiffExpandedGapLike<TLine = unknown> {
  lines: TLine[];
  loading?: boolean;
  error?: string | null;
  hasMore?: boolean;
  totalLines?: number | null;
}

export interface PersistedDiffExpandedGap<TLine = unknown> {
  lines: TLine[];
  hasMore?: boolean;
  totalLines?: number | null;
}

export interface DiffReviewStateSnapshot<TLine = unknown> {
  /** Map of file path -> diff fingerprint at the time it was marked viewed */
  viewedFiles: Record<string, string>;
  /** Collapsed file paths */
  collapsedFiles: string[];
  /** File paths present in this comparison when snapshot was taken */
  knownFilePaths: string[];
  /** Per-file diff fingerprints when snapshot was taken (used to invalidate stale gaps on refresh) */
  fileFingerprints: Record<string, string>;
  /** Resolved VCS snapshot identity when snapshot was taken (null if unpinned/absent) */
  snapshotIdentity: string | null;
  activeFilePath: string | null;
  activeHunk: ActiveDiffHunkTarget | null;
  expandedGaps: Record<string, PersistedDiffExpandedGap<TLine>>;
  visibleFileLimit: number;
}

export function diffReviewStateKey(
  sessionKey: string,
  workspace: string | null | undefined,
  spec: VcsDiffSpec,
): string {
  return `${sessionKey}\0${workspace ?? ""}\0${diffComparisonScopeKey(spec)}`;
}

export function computeDiffSnapshotIdentity(
  doc: Pick<
    VcsDiffDocument,
    | "resolved_from_commit"
    | "resolved_to_commit"
    | "operation_id"
    | "live_tree"
    | "live_side"
  >,
): string | null {
  const from = doc.resolved_from_commit ?? "";
  const to = doc.resolved_to_commit ?? "";
  const op = doc.operation_id ?? "";
  const liveTree = doc.live_tree ?? "";
  const liveSide = doc.live_side ?? "";
  if (!from && !to && !op && !liveTree && !liveSide) {
    return null;
  }
  return [from, to, op, liveTree, liveSide].join("\0");
}

export function isDiffFileContentOpaque(
  file: VcsDiffDocument["files"][number],
  doc: Pick<VcsDiffDocument, "truncated_reason">,
): boolean {
  return Boolean(
    file.is_binary || file.truncated_reason || doc.truncated_reason,
  );
}

function fnv1aFeed(hash: number, str: string): number {
  let h = hash >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

export function computeDiffHunkKey(
  hunk: VcsDiffDocument["files"][number]["hunks"][number],
): string {
  let h1 = 2166136261;
  let h2 = 2166136261 ^ 0x9e3779b9;
  const feed = (s: string) => {
    h1 = fnv1aFeed(h1, s);
    h1 = fnv1aFeed(h1, "\0");
    h2 = fnv1aFeed(h2, "\x1f");
    h2 = fnv1aFeed(h2, s);
  };
  feed(hunk.header);
  for (const line of hunk.lines) {
    feed(line.kind);
    feed(line.old_line == null ? "" : String(line.old_line));
    feed(line.new_line == null ? "" : String(line.new_line));
    feed(line.text);
  }
  return `${h1.toString(16)}-${h2.toString(16)}-${hunk.lines.length}`;
}

export function resolveActiveHunkIndex(
  hunks: ReadonlyArray<{ filePath: string; hunkKey: string }>,
  target: ActiveDiffHunkTarget | null,
): number {
  if (!target) return -1;
  return hunks.findIndex(
    (h) => h.filePath === target.filePath && h.hunkKey === target.hunkKey,
  );
}

export function sanitizePersistedExpandedGaps<TLine>(
  gaps: Record<string, DiffExpandedGapLike<TLine>>,
): Record<string, PersistedDiffExpandedGap<TLine>> {
  const out: Record<string, PersistedDiffExpandedGap<TLine>> =
    Object.create(null);
  for (const [gapKey, state] of Object.entries(gaps)) {
    if (!state || !Array.isArray(state.lines)) continue;
    if (state.lines.length === 0 && state.hasMore !== false) continue;
    const entry: PersistedDiffExpandedGap<TLine> = {
      lines: state.lines,
    };
    if (state.hasMore !== undefined) entry.hasMore = state.hasMore;
    if (state.totalLines !== undefined) entry.totalLines = state.totalLines;
    out[gapKey] = entry;
  }
  return out;
}

export function computeDiffFileFingerprint(
  file: VcsDiffDocument["files"][number],
): string {
  let h1 = 2166136261;
  let h2 = 2166136261 ^ 0x9e3779b9;
  const feed = (s: string) => {
    h1 = fnv1aFeed(h1, s);
    h1 = fnv1aFeed(h1, "\0");
    h2 = fnv1aFeed(h2, "\x1f");
    h2 = fnv1aFeed(h2, s);
  };

  feed(file.path);
  feed(file.old_path ?? "");
  feed(file.status);
  feed(file.is_binary ? "bin:1" : "bin:0");
  feed(file.mode_changed ? "mode:1" : "mode:0");
  feed(file.truncated_reason ?? "");

  let lineCount = 0;
  for (const hunk of file.hunks) {
    feed(hunk.header);
    for (const line of hunk.lines) {
      lineCount += 1;
      feed(line.kind);
      feed(line.old_line == null ? "" : String(line.old_line));
      feed(line.new_line == null ? "" : String(line.new_line));
      feed(line.text);
    }
  }
  return `${h1.toString(16)}-${h2.toString(16)}-${file.hunks.length}-${lineCount}`;
}

export function reconcileDiffReviewState<TLine = unknown>(
  doc: VcsDiffDocument,
  saved:
    | (Omit<DiffReviewStateSnapshot<TLine>, "expandedGaps"> & {
        expandedGaps: Record<string, DiffExpandedGapLike<TLine>>;
      })
    | undefined,
  isAutoCollapsed: (path: string) => boolean,
  initialVisibleFileLimit: number,
): {
  viewedFiles: Map<string, string>;
  collapsedFiles: Set<string>;
  activeFilePath: string | null;
  activeHunk: ActiveDiffHunkTarget | null;
  expandedGaps: Record<string, PersistedDiffExpandedGap<TLine>>;
  visibleFileLimit: number;
  fileFingerprints: Map<string, string>;
  snapshotIdentity: string | null;
  invalidatedViewedPaths: string[];
  snapshot: DiffReviewStateSnapshot<TLine>;
} {
  const fileFingerprints = new Map<string, string>();
  const fileFingerprintsRecord: Record<string, string> = Object.create(null);
  const filesByPath = new Map<string, VcsDiffDocument["files"][number]>();
  const knownFilePaths: string[] = [];
  for (const f of doc.files) {
    const fp = computeDiffFileFingerprint(f);
    fileFingerprints.set(f.path, fp);
    fileFingerprintsRecord[f.path] = fp;
    filesByPath.set(f.path, f);
    knownFilePaths.push(f.path);
  }

  const currentSnapshotIdentity = computeDiffSnapshotIdentity(doc);
  const snapshotMatches =
    currentSnapshotIdentity !== null &&
    saved?.snapshotIdentity === currentSnapshotIdentity;

  const viewedFiles = new Map<string, string>();
  const collapsedFiles = new Set<string>();
  const invalidatedViewedPaths: string[] = [];
  let activeFilePath: string | null = null;
  let activeHunk: ActiveDiffHunkTarget | null = null;
  const expandedGaps: Record<string, PersistedDiffExpandedGap<TLine>> =
    Object.create(null);
  let visibleFileLimit = initialVisibleFileLimit;

  if (!saved) {
    for (const f of doc.files) {
      if (isAutoCollapsed(f.path)) {
        collapsedFiles.add(f.path);
      }
    }
  } else {
    const knownSet = new Set(saved.knownFilePaths);
    const savedCollapsed = new Set(saved.collapsedFiles);
    const invalidatedSet = new Set<string>();

    for (const f of doc.files) {
      const fp = fileFingerprints.get(f.path)!;
      if (Object.prototype.hasOwnProperty.call(saved.viewedFiles, f.path)) {
        const opaque = isDiffFileContentOpaque(f, doc);
        const canTrustFingerprint = !opaque || snapshotMatches;
        if (canTrustFingerprint && saved.viewedFiles[f.path] === fp) {
          viewedFiles.set(f.path, fp);
        } else {
          invalidatedSet.add(f.path);
          invalidatedViewedPaths.push(f.path);
        }
      }
    }

    for (const f of doc.files) {
      if (invalidatedSet.has(f.path)) {
        if (isAutoCollapsed(f.path)) {
          collapsedFiles.add(f.path);
        }
      } else if (savedCollapsed.has(f.path)) {
        collapsedFiles.add(f.path);
      } else if (!knownSet.has(f.path) && isAutoCollapsed(f.path)) {
        collapsedFiles.add(f.path);
      }
    }

    if (saved.activeFilePath && fileFingerprints.has(saved.activeFilePath)) {
      activeFilePath = saved.activeFilePath;
    }

    if (saved.activeHunk) {
      const targetFile = filesByPath.get(saved.activeHunk.filePath);
      if (
        targetFile &&
        targetFile.hunks.some(
          (h) => computeDiffHunkKey(h) === saved.activeHunk!.hunkKey,
        )
      ) {
        activeHunk = {
          filePath: saved.activeHunk.filePath,
          hunkKey: saved.activeHunk.hunkKey,
        };
      }
    }

    if (snapshotMatches) {
      const sanitized = sanitizePersistedExpandedGaps(saved.expandedGaps);
      for (const [gapKey, gapState] of Object.entries(sanitized)) {
        const sepIdx = gapKey.lastIndexOf(":");
        if (sepIdx <= 0) continue;
        const fpPath = gapKey.slice(0, sepIdx);
        const curFp = fileFingerprints.get(fpPath);
        if (!curFp) continue;
        const prevFp =
          saved.fileFingerprints &&
          Object.prototype.hasOwnProperty.call(saved.fileFingerprints, fpPath)
            ? saved.fileFingerprints[fpPath]
            : undefined;
        if (prevFp && prevFp !== curFp) continue;
        expandedGaps[gapKey] = gapState;
      }
    }

    visibleFileLimit = Math.max(
      initialVisibleFileLimit,
      saved.visibleFileLimit || initialVisibleFileLimit,
    );
  }

  const viewedRecord: Record<string, string> = Object.create(null);
  for (const [k, v] of viewedFiles) {
    viewedRecord[k] = v;
  }

  return {
    viewedFiles,
    collapsedFiles,
    activeFilePath,
    activeHunk,
    expandedGaps,
    visibleFileLimit,
    fileFingerprints,
    snapshotIdentity: currentSnapshotIdentity,
    invalidatedViewedPaths,
    snapshot: {
      viewedFiles: viewedRecord,
      collapsedFiles: [...collapsedFiles],
      knownFilePaths,
      fileFingerprints: fileFingerprintsRecord,
      snapshotIdentity: currentSnapshotIdentity,
      activeFilePath,
      activeHunk,
      expandedGaps,
      visibleFileLimit,
    },
  };
}

export function flattenVisibleDiffTree<TFile extends { path: string }>(
  nodes: DiffTreeNode<TFile>[],
  collapsedDirs: ReadonlySet<string>,
): DiffVisibleTreeRow[] {
  const out: DiffVisibleTreeRow[] = [];
  function walk(
    list: DiffTreeNode<TFile>[],
    depth: number,
    parentKey: string | null,
  ) {
    for (const node of list) {
      if (node.kind === "dir") {
        const key = `dir:${node.id}`;
        const expanded = !collapsedDirs.has(node.id);
        out.push({
          kind: "dir",
          key,
          id: node.id,
          name: node.name,
          depth,
          parentKey,
          expanded,
          hasChildren: node.children.length > 0,
        });
        if (expanded) {
          walk(node.children, depth + 1, key);
        }
      } else {
        out.push({
          kind: "file",
          key: `file:${node.file.path}`,
          path: node.file.path,
          name: node.name,
          depth,
          parentKey,
        });
      }
    }
  }
  walk(nodes, 0, null);
  return out;
}

export function findDiffTreeAncestorDirIds<TFile extends { path: string }>(
  nodes: DiffTreeNode<TFile>[],
  filePath: string,
): string[] {
  const trail: string[] = [];
  function walk(list: DiffTreeNode<TFile>[]): boolean {
    for (const node of list) {
      if (node.kind === "file") {
        if (node.file.path === filePath) return true;
      } else {
        trail.push(node.id);
        if (walk(node.children)) return true;
        trail.pop();
      }
    }
    return false;
  }
  return walk(nodes) ? trail : [];
}

export type DiffTreeNavAction =
  | { kind: "focus"; key: string }
  | { kind: "expand"; dirId: string }
  | { kind: "collapse"; dirId: string }
  | { kind: "activate"; row: DiffVisibleTreeRow }
  | null;

export function nextDiffTreeAction(
  rows: DiffVisibleTreeRow[],
  currentKey: string | null,
  key: string,
): DiffTreeNavAction {
  if (rows.length === 0) return null;
  const idx = currentKey ? rows.findIndex((r) => r.key === currentKey) : -1;
  const cur = idx >= 0 ? rows[idx] : undefined;

  if (key === "ArrowDown") {
    const nextIdx = Math.min(rows.length - 1, idx < 0 ? 0 : idx + 1);
    return { kind: "focus", key: rows[nextIdx]!.key };
  }
  if (key === "ArrowUp") {
    const nextIdx = idx <= 0 ? 0 : idx - 1;
    return { kind: "focus", key: rows[nextIdx]!.key };
  }
  if (key === "Home") {
    return { kind: "focus", key: rows[0]!.key };
  }
  if (key === "End") {
    return { kind: "focus", key: rows[rows.length - 1]!.key };
  }
  if (key === "ArrowRight") {
    if (!cur) return { kind: "focus", key: rows[0]!.key };
    if (cur.kind === "dir") {
      if (!cur.expanded) return { kind: "expand", dirId: cur.id };
      if (idx + 1 < rows.length && rows[idx + 1]!.parentKey === cur.key) {
        return { kind: "focus", key: rows[idx + 1]!.key };
      }
    }
    return null;
  }
  if (key === "ArrowLeft") {
    if (!cur) return null;
    if (cur.kind === "dir" && cur.expanded) {
      return { kind: "collapse", dirId: cur.id };
    }
    if (cur.parentKey) {
      return { kind: "focus", key: cur.parentKey };
    }
    return null;
  }
  if (key === "Enter" || key === " ") {
    if (!cur) return { kind: "focus", key: rows[0]!.key };
    return { kind: "activate", row: cur };
  }
  return null;
}

export function displayDiffFilePath(file: DiffFilePathInput): string {
  if (
    (file.status === "renamed" || file.status === "copied") &&
    file.old_path &&
    file.old_path !== file.path
  ) {
    return `${file.old_path} → ${file.path}`;
  }
  return file.path;
}

export function splitDiffFilePath(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

export function splitDiffDisplayPath(
  file: DiffFilePathInput,
): { dir: string; name: string; full: string } {
  const full = displayDiffFilePath(file);
  const isRenamedOrCopied =
    (file.status === "renamed" || file.status === "copied") &&
    Boolean(file.old_path) &&
    file.old_path !== file.path;
  if (isRenamedOrCopied) {
    const { dir: newDir, name: newName } = splitDiffFilePath(file.path);
    return {
      dir: `${file.old_path} → ${newDir}`,
      name: newName,
      full,
    };
  }
  const { dir, name } = splitDiffFilePath(file.path);
  return { dir, name, full };
}
