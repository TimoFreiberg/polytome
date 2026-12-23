import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  UnfoldVertical,
} from "lucide-solid";
import type { VcsDiffDocument, VcsDiffSpec } from "./bridge-contract";
import { RpcCallError } from "./transport";
import { writeClipboard } from "./model";
import { isEditableTarget, isImeEvent, isRecordingShortcut } from "./keys";
import {
  clearPaneScrollLock,
  usePaneScrollMemory,
  type DocumentProps,
} from "./Documents";

type DiffFileEntry = VcsDiffDocument["files"][number];
type DiffHunkEntry = DiffFileEntry["hunks"][number];
type DiffLineEntry = DiffHunkEntry["lines"][number];
type DiffViewMode = "unified" | "split";
type BuiltinDiffPresetId = "working_copy" | "parent_to_wc" | "trunk_to_wc";
type DiffPresetId = BuiltinDiffPresetId | "custom" | "custom_range";
type DiffFetchResult =
  | { ok: true; doc: VcsDiffDocument; workspace: string | null }
  | {
      ok: false;
      error: string;
      errorCode: string | null;
      tooLarge: { bytes: number; limitBytes: number } | null;
      workspace: string | null;
    };

export interface DiffFilterRequest {
  paths: string[];
  banner: string;
  workspace?: string | null;
  seq: number;
}

const [diffFilterMap, setDiffFilterMap] = createSignal<
  Record<string, DiffFilterRequest>
>({});
let diffFilterSeq = 0;

export function setDiffFilterRequest(
  sessionKey: string,
  req: Omit<DiffFilterRequest, "seq"> | null,
) {
  setDiffFilterMap((prev) => {
    if (!req || req.paths.length === 0) {
      if (!(sessionKey in prev)) return prev;
      const { [sessionKey]: _, ...rest } = prev;
      return rest;
    }
    return {
      ...prev,
      [sessionKey]: {
        paths: [...req.paths],
        banner: req.banner,
        workspace: req.workspace ?? null,
        seq: ++diffFilterSeq,
      },
    };
  });
}

export function clearDiffFilterRequest(sessionKey: string) {
  setDiffFilterRequest(sessionKey, null);
}

function normalizeDiffPath(raw: string): string {
  return raw.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

const DIFF_PRESETS: Array<{
  id: BuiltinDiffPresetId;
  label: string;
  revText: string;
  spec: VcsDiffSpec;
}> = [
  {
    id: "working_copy",
    label: "Working copy (@)",
    revText: "@",
    spec: { kind: "working_copy" },
  },
  {
    id: "parent_to_wc",
    label: "Parent..@ (@-..@)",
    revText: "@-..@",
    spec: { kind: "range", from: "@-", to: "@" },
  },
  {
    id: "trunk_to_wc",
    label: "Branch since merge base",
    revText: "trunk()..@",
    spec: { kind: "branch" },
  },
];

function workspaceLabel(ws: string) {
  return ws.startsWith("/") ? ws : `.workspaces/${ws}`;
}

function matchPresetForText(raw: string): BuiltinDiffPresetId | null {
  const trimmed = raw.trim();
  for (const preset of DIFF_PRESETS) {
    if (preset.revText === trimmed) return preset.id;
  }
  return null;
}

function resolveRevsetInputSpec(
  raw: string,
): { preset: BuiltinDiffPresetId | "custom"; spec: VcsDiffSpec } | null {
  const rev = raw.trim();
  if (!rev) return null;
  const matched = matchPresetForText(rev);
  if (matched) {
    const found = DIFF_PRESETS.find((item) => item.id === matched)!;
    return { preset: matched, spec: { ...found.spec } };
  }
  return { preset: "custom", spec: { kind: "revision", rev } };
}

function resolveRangeInputSpec(fromRaw: string, toRaw: string): VcsDiffSpec | null {
  const from = fromRaw.trim();
  const to = toRaw.trim();
  if (!from || !to) return null;
  return { kind: "range", from, to };
}

function formatDiffError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err);
}

function parseDiffFetchError(err: unknown): {
  error: string;
  errorCode: string | null;
  tooLarge: { bytes: number; limitBytes: number } | null;
} {
  const error = formatDiffError(err);
  let errorCode: string | null = null;
  let tooLarge: { bytes: number; limitBytes: number } | null = null;
  if (err instanceof RpcCallError) {
    errorCode = err.code;
    if (err.code === "diff_too_large" && err.raw && typeof err.raw === "object") {
      const raw = err.raw as Record<string, unknown>;
      if (typeof raw.bytes === "number" && typeof raw.limit_bytes === "number") {
        tooLarge = { bytes: raw.bytes, limitBytes: raw.limit_bytes };
      }
    }
  } else if (error.startsWith("diff_too_large · ")) {
    errorCode = "diff_too_large";
  }
  return { error, errorCode, tooLarge };
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function commentLineKey(
  filePath: string,
  side: "old" | "new",
  lineNum: number | null,
): string {
  return `${filePath}:${side}:${lineNum ?? ""}`;
}

type CommentAnchor = {
  key: string;
  filePath: string;
  revLabel: string;
  side: "old" | "new" | "ctx";
  lineNumber: number | null;
  text: string;
};

type SplitRow = {
  left: DiffLineEntry | null;
  right: DiffLineEntry | null;
};

type ExpandedGapState = {
  lines: DiffLineEntry[];
  loading: boolean;
  error: string | null;
};

type GapDescriptor = {
  key: string;
  direction: "up" | "down";
  remaining: number;
  fetchCount: number;
  startLine: number;
  endLine: number;
  oldBase: number | null;
  newBase: number | null;
  side: "old" | "new";
  path: string;
};

const DIFF_MODE_STORAGE_KEY = "pt.diff.mode";
const EXPAND_STEP = 20;
const MAX_EXPAND_ALL_GAP = 200;
const INITIAL_VISIBLE_FILES = 50;
const VISIBLE_FILES_STEP = 50;
const NARROW_VIEWPORT_PX = 860;
const NARROW_CONTAINER_PX = 600;

function readStoredDiffMode(): DiffViewMode {
  try {
    return window.localStorage.getItem(DIFF_MODE_STORAGE_KEY) === "split"
      ? "split"
      : "unified";
  } catch {
    return "unified";
  }
}

function writeStoredDiffMode(mode: DiffViewMode): void {
  try {
    window.localStorage.setItem(DIFF_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function parseHunkBounds(hunk: DiffHunkEntry): {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
} | null {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(hunk.header);
  if (!m) return null;
  const oldStart = Number(m[1]);
  const oldCount = m[2] !== undefined ? Number(m[2]) : 1;
  const newStart = Number(m[3]);
  const newCount = m[4] !== undefined ? Number(m[4]) : 1;
  return {
    oldStart,
    oldEnd: oldCount === 0 ? oldStart : oldStart + oldCount - 1,
    newStart,
    newEnd: newCount === 0 ? newStart : newStart + newCount - 1,
  };
}

function buildSplitRows(lines: DiffLineEntry[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }
    const dels: DiffLineEntry[] = [];
    const adds: DiffLineEntry[] = [];
    while (i < lines.length && lines[i]!.kind === "del") {
      dels.push(lines[i]!);
      i += 1;
    }
    while (i < lines.length && lines[i]!.kind === "add") {
      adds.push(lines[i]!);
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let j = 0; j < count; j += 1) {
      rows.push({
        left: dels[j] ?? null,
        right: adds[j] ?? null,
      });
    }
  }
  return rows;
}

type HunkRef = {
  id: string;
  filePath: string;
  fileIndex: number;
  hunkIndex: number;
  header: string;
};

type StatusMeta = {
  code: "A" | "M" | "D" | "R" | "C";
  label: string;
  cls: "added" | "modified" | "deleted" | "renamed";
};

function statusMeta(status?: string): StatusMeta {
  switch (status) {
    case "added":
      return { code: "A", label: "Added", cls: "added" };
    case "deleted":
      return { code: "D", label: "Deleted", cls: "deleted" };
    case "copied":
      return { code: "C", label: "Copied", cls: "renamed" };
    case "renamed":
      return { code: "R", label: "Renamed", cls: "renamed" };
    case "modified":
    default:
      return { code: "M", label: "Modified", cls: "modified" };
  }
}

function fileCounts(file: DiffFileEntry): {
  additions: number;
  deletions: number;
} {
  if (
    typeof file.additions === "number" &&
    typeof file.deletions === "number"
  ) {
    return { additions: file.additions, deletions: file.deletions };
  }
  let additions = 0;
  let deletions = 0;
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.kind === "add") additions += 1;
      else if (line.kind === "del") deletions += 1;
    }
  }
  return { additions, deletions };
}

function displayFilePath(file: DiffFileEntry): string {
  if ((file.status === "renamed" || file.status === "copied") && file.old_path && file.old_path !== file.path) {
    return `${file.old_path} → ${file.path}`;
  }
  return file.path;
}

function isInNonNavigableContext(target: EventTarget | null): boolean {
  if (isEditableTarget(target)) return true;
  if (isEditableTarget(document.activeElement)) return true;
  const checkEl = (node: EventTarget | null) =>
    node instanceof Element &&
    !!node.closest(
      '.cm-editor, .cm-content, .xterm, [data-terminal-pane], [role="dialog"], [role="alertdialog"], .modal, .palette',
    );
  return checkEl(target) || checkEl(document.activeElement);
}

export function DiffViewer(p: DocumentProps) {
  let scroller: HTMLDivElement | undefined;
  let revInputEl: HTMLInputElement | undefined;
  let fromInputEl: HTMLInputElement | undefined;
  let commentFormEl: HTMLFormElement | undefined;
  let commentScrollRaf = 0;
  const [preset, setPreset] = createSignal<DiffPresetId>("working_copy");
  const [revision, edit] = createSignal("@");
  const [fromRev, setFromRev] = createSignal("@-");
  const [toRev, setToRev] = createSignal("@");
  const [spec, apply] = createSignal<VcsDiffSpec>({ kind: "working_copy" });
  const [workspace, setWorkspace] = createSignal<string>("");
  const [workspaces, setWorkspaces] = createSignal<string[]>([]);
  const [filterPaths, setFilterPaths] = createSignal<string[]>([]);
  const [filterBanner, setFilterBanner] = createSignal<string>("");
  const [refreshSeq, setRefreshSeq] = createSignal<number>(0);
  const [commentingAnchor, setCommentingAnchor] =
    createSignal<CommentAnchor | null>(null);
  const [commentText, setCommentText] = createSignal("");
  const [collapsedFiles, setCollapsedFiles] = createSignal<
    Record<string, boolean>
  >({});
  const [activeHunkIndex, setActiveHunkIndex] = createSignal<number>(-1);
  const [activeFilePath, setActiveFilePath] = createSignal<string | null>(null);
  const [preferredMode, setPreferredMode] = createSignal<DiffViewMode>(
    readStoredDiffMode(),
  );
  const [viewportWidth, setViewportWidth] = createSignal<number>(
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [containerWidth, setContainerWidth] = createSignal<number>(0);
  const [expandedGaps, setExpandedGaps] = createSignal<
    Record<string, ExpandedGapState>
  >({});
  const [visibleFileLimit, setVisibleFileLimit] = createSignal<number>(
    INITIAL_VISIBLE_FILES,
  );

  const fileEls = new Map<string, HTMLElement>();
  const hunkEls = new Map<string, HTMLElement>();

  const scrollKey = () => `${p.view.session_key}\0${p.pane.id}`;

  async function refreshWorkspaces() {
    const sessionKey = p.view.session_key;
    try {
      const next = await p.client.call({
        type: "list_vcs_workspaces",
        session_key: sessionKey,
      });
      if (p.view.session_key !== sessionKey) return;
      batch(() => {
        setWorkspaces(next);
        const current = workspace();
        if (current !== "" && !next.includes(current)) {
          setWorkspace("");
        }
      });
    } catch {
      if (p.view.session_key === sessionKey) {
        batch(() => {
          setWorkspaces([]);
          if (workspace() !== "") {
            setWorkspace("");
          }
        });
      }
    }
  }

  let lastAppliedFilterKey = "";

  createEffect(() => {
    // Re-discover workspaces and sync any active filter request when switching sessions.
    const sessionKey = p.view.session_key;
    const req = diffFilterMap()[sessionKey];
    const reqKey = req ? `${sessionKey}:${req.seq}` : `${sessionKey}:none`;
    if (req && reqKey !== lastAppliedFilterKey) {
      lastAppliedFilterKey = reqKey;
      batch(() => {
        setFilterPaths(req.paths);
        setFilterBanner(req.banner);
        setPreset("working_copy");
        edit("@");
        apply({ kind: "working_copy" });
        setWorkspace(req.workspace ?? "");
        setRefreshSeq((n) => n + 1);
      });
      void refreshWorkspaces();
      return;
    }
    if (!req && !lastAppliedFilterKey.startsWith(`${sessionKey}:`)) {
      lastAppliedFilterKey = reqKey;
      batch(() => {
        setFilterPaths([]);
        setFilterBanner("");
        setWorkspace("");
      });
      void refreshWorkspaces();
    }
  });

  function clearFilter() {
    batch(() => {
      setFilterPaths([]);
      setFilterBanner("");
    });
    clearDiffFilterRequest(p.view.session_key);
  }

  const diffQuery = createMemo(() => ({
    sessionKey: p.view.session_key,
    spec: spec(),
    workspace: workspace() || undefined,
    refreshSeq: refreshSeq(),
  }));

  const [data] = createResource(
    diffQuery,
    async (q): Promise<DiffFetchResult> => {
      const reqWorkspace = q.workspace ?? null;
      try {
        const doc = await p.client.call({
          type: "get_vcs_diff",
          session_key: q.sessionKey,
          spec: q.spec,
          workspace: q.workspace,
        });
        return { ok: true, doc, workspace: reqWorkspace };
      } catch (err) {
        if (q.workspace) {
          void refreshWorkspaces();
        }
        return {
          ok: false,
          ...parseDiffFetchError(err),
          workspace: reqWorkspace,
        };
      }
    },
  );

  const loadedWorkspace = createMemo<string | null>(
    () => data()?.workspace ?? null,
  );

  const requestedWorkspace = createMemo<string | null>(
    () => workspace() || null,
  );

  const isStale = createMemo(
    () =>
      data.loading ||
      (data() !== undefined && loadedWorkspace() !== requestedWorkspace()),
  );

  const diffDoc = createMemo(() => {
    const res = data();
    return res?.ok ? res.doc : undefined;
  });

  const diffError = createMemo(() => {
    const res = data();
    return res && !res.ok ? res.error : null;
  });

  const isDiffTooLarge = createMemo(() => {
    const res = data();
    return Boolean(res && !res.ok && res.errorCode === "diff_too_large");
  });

  const diffTooLargeDetail = createMemo(() => {
    const res = data();
    if (!res || res.ok) return "";
    if (res.tooLarge) {
      return `This diff exceeds the ${formatMiB(res.tooLarge.limitBytes)} display limit (at least ${formatMiB(res.tooLarge.bytes)}). Compare a narrower revision range or inspect it in a terminal.`;
    }
    return res.error;
  });

  const diffHostId = () => p.client.summary(p.view.session_key)?.host_id ?? "local";
  const diffIsRemote = () => diffHostId() !== "local";
  const diffProjectRoot = () =>
    p.client.summary(p.view.session_key)?.project_path ||
    p.view.header.project_cwd ||
    p.view.header.cwd ||
    "";
  const [externalOpenError, setExternalOpenError] = createSignal("");
  const [copiedDiffPath, setCopiedDiffPath] = createSignal(false);
  let copiedDiffPathTimer: ReturnType<typeof setTimeout> | null = null;
  onCleanup(() => {
    if (copiedDiffPathTimer !== null) {
      clearTimeout(copiedDiffPathTimer);
      copiedDiffPathTimer = null;
    }
  });

  const diffWorkspaceRelPath = () => {
    const ws = loadedWorkspace();
    return ws ? `${workspaceLabel(ws)}` : "";
  };

  const diffTargetRelPath = () => {
    const wsRel = diffWorkspaceRelPath();
    const filtered = filterPaths()[0];
    if (!filtered) return wsRel;
    const clean = normalizeDiffPath(filtered);
    if (!clean) return wsRel;
    if (!wsRel) return clean;
    if (clean === wsRel || clean.startsWith(`${wsRel}/`)) return clean;
    return `${wsRel}/${clean}`;
  };

  const diffCopyTarget = () => {
    const rel = diffTargetRelPath();
    const root = diffProjectRoot().replace(/\/+$/, "");
    if (!rel) return diffProjectRoot();
    if (filterPaths()[0] && !diffWorkspaceRelPath()) return rel;
    return root ? `${root}/${rel}` : rel;
  };

  async function copyDiffPath() {
    if (isStale()) return;
    const target = diffCopyTarget();
    if (!target) return;
    const ok = await writeClipboard(target);
    if (ok) {
      setCopiedDiffPath(true);
      if (copiedDiffPathTimer !== null) clearTimeout(copiedDiffPathTimer);
      copiedDiffPathTimer = setTimeout(() => {
        copiedDiffPathTimer = null;
        setCopiedDiffPath(false);
      }, 1600);
    }
  }

  async function openDiffInEditor() {
    if (isStale()) return;
    const root = diffProjectRoot();
    if (!root || diffIsRemote()) return;
    setExternalOpenError("");
    const relPath = diffTargetRelPath();
    try {
      await p.client.call({
        type: "open_in_editor",
        host_id: diffHostId(),
        root,
        rel_path: relPath,
      });
    } catch (err) {
      setExternalOpenError(String(err));
    }
  }

  async function openDiffInTerminal() {
    if (isStale()) return;
    const root = diffProjectRoot();
    if (!root || diffIsRemote()) return;
    setExternalOpenError("");
    const relPath = diffTargetRelPath();
    try {
      await p.client.call({
        type: "open_in_terminal",
        host_id: diffHostId(),
        root,
        ...(relPath ? { rel_path: relPath } : {}),
      });
    } catch (err) {
      setExternalOpenError(String(err));
    }
  }

  usePaneScrollMemory(() => scroller, scrollKey, false);

  createEffect(() => {
    // Reset per-document UI state whenever the query or diff snapshot changes.
    diffQuery();
    data();
    setCollapsedFiles({});
    setActiveHunkIndex(-1);
    setActiveFilePath(null);
    setCommentingAnchor(null);
    setCommentText("");
    setExpandedGaps({});
    setVisibleFileLimit(INITIAL_VISIBLE_FILES);
    setExternalOpenError("");
  });

  const isNarrow = createMemo(
    () =>
      viewportWidth() < NARROW_VIEWPORT_PX ||
      (containerWidth() > 0 && containerWidth() < NARROW_CONTAINER_PX),
  );

  const effectiveMode = createMemo<DiffViewMode>(() =>
    preferredMode() === "split" && !isNarrow() ? "split" : "unified",
  );

  const narrowFallback = createMemo(
    () => preferredMode() === "split" && isNarrow(),
  );

  function selectMode(next: DiffViewMode) {
    setPreferredMode(next);
    writeStoredDiffMode(next);
  }

  function gapDescriptor(
    file: DiffFileEntry,
    hi: number,
    stepLimit = EXPAND_STEP,
  ): GapDescriptor | null {
    const curBounds = file.hunks[hi] ? parseHunkBounds(file.hunks[hi]!) : null;
    if (!curBounds) return null;
    const isDeleted = file.status === "deleted";
    const key = `${file.path}:${hi}`;
    const expandedCount = expandedGaps()[key]?.lines.length ?? 0;
    const side: "old" | "new" = isDeleted ? "old" : "new";
    const path = isDeleted ? (file.old_path ?? file.path) : file.path;

    if (hi === 0) {
      const anchor = isDeleted ? curBounds.oldStart : curBounds.newStart;
      const total = Math.max(0, anchor - 1);
      if (total === 0) return null;
      const remaining = Math.max(0, total - expandedCount);
      const fetchCount = Math.min(stepLimit, remaining);
      const endLine = anchor - 1 - expandedCount;
      const startLine = endLine - fetchCount + 1;
      return {
        key,
        direction: "up",
        remaining,
        fetchCount,
        startLine,
        endLine,
        oldBase: isDeleted ? startLine : startLine + (curBounds.oldStart - curBounds.newStart),
        newBase: isDeleted ? null : startLine,
        side,
        path,
      };
    }

    const prevBounds = file.hunks[hi - 1] ? parseHunkBounds(file.hunks[hi - 1]!) : null;
    if (!prevBounds) return null;
    const curStart = isDeleted ? curBounds.oldStart : curBounds.newStart;
    const prevEnd = isDeleted ? prevBounds.oldEnd : prevBounds.newEnd;
    const total = Math.max(0, curStart - prevEnd - 1);
    if (total === 0) return null;
    const remaining = Math.max(0, total - expandedCount);
    const fetchCount = Math.min(stepLimit, remaining);
    const startLine = prevEnd + 1 + expandedCount;
    return {
      key,
      direction: "down",
      remaining,
      fetchCount,
      startLine,
      endLine: startLine + fetchCount - 1,
      oldBase: prevBounds.oldEnd + 1 + expandedCount,
      newBase: isDeleted ? null : startLine,
      side,
      path,
    };
  }

  async function expandGap(file: DiffFileEntry, hi: number, expandAll = false) {
    if (isStale()) return;
    const loadedDoc = diffDoc();
    if (!loadedDoc) return;
    const gap = gapDescriptor(
      file,
      hi,
      expandAll ? MAX_EXPAND_ALL_GAP : EXPAND_STEP,
    );
    if (!gap || gap.remaining <= 0) return;
    const current = expandedGaps()[gap.key];
    if (current?.loading) return;
    const requestSpec = spec();
    const requestWorkspace = loadedWorkspace() || undefined;
    const { resolved_from_commit, resolved_to_commit, operation_id, live_tree, live_side } = loadedDoc;

    setExpandedGaps((prev) => ({
      ...prev,
      [gap.key]: {
        lines: prev[gap.key]?.lines ?? [],
        loading: true,
        error: null,
      },
    }));

    try {
      const res = await p.client.call({
        type: "get_vcs_file_lines",
        session_key: p.view.session_key,
        resolved_from_commit, resolved_to_commit, operation_id, live_tree, live_side,
        side: gap.side,
        path: gap.path,
        start_line: gap.startLine,
        end_line: gap.endLine,
        workspace: requestWorkspace,
      });
      if (diffDoc() !== loadedDoc || spec() !== requestSpec || (workspace() || undefined) !== requestWorkspace) {
        return;
      }
      const fetched: DiffLineEntry[] = res.lines.map((text, idx) => ({
        kind: "context",
        old_line:
          gap.oldBase != null && gap.oldBase + idx > 0
            ? gap.oldBase + idx
            : null,
        new_line: gap.newBase != null ? gap.newBase + idx : null,
        text,
      }));
      setExpandedGaps((prev) => {
        const existing = prev[gap.key]?.lines ?? [];
        const merged =
          gap.direction === "up"
            ? [...fetched, ...existing]
            : [...existing, ...fetched];
        return {
          ...prev,
          [gap.key]: {
            lines: merged,
            loading: false,
            error: null,
          },
        };
      });
    } catch (err) {
      if (diffDoc() !== loadedDoc || spec() !== requestSpec || (workspace() || undefined) !== requestWorkspace) {
        return;
      }
      setExpandedGaps((prev) => ({
        ...prev,
        [gap.key]: {
          lines: prev[gap.key]?.lines ?? [],
          loading: false,
          error: String(err),
        },
      }));
    }
  }

  const allFiles = createMemo(() => diffDoc()?.files ?? []);

  const normalizedFilterSet = createMemo(() => {
    const set = new Set<string>();
    for (const raw of filterPaths()) {
      const norm = normalizeDiffPath(raw);
      if (norm) set.add(norm);
    }
    return set;
  });

  const isFiltered = createMemo(() => normalizedFilterSet().size > 0);

  const activeFilterBanner = createMemo(() => {
    if (!isFiltered()) return "";
    if (spec().kind === "working_copy") {
      return filterBanner() || "Working copy · may include other edits";
    }
    const count = normalizedFilterSet().size;
    return `Filtered to ${count} ${count === 1 ? "file" : "files"}`;
  });

  const files = createMemo(() => {
    const list = allFiles();
    const filterSet = normalizedFilterSet();
    if (filterSet.size === 0) return list;
    const ws = loadedWorkspace();
    const matches = (path?: string | null) => {
      if (!path) return false;
      const norm = normalizeDiffPath(path);
      if (ws) {
        return filterSet.has(`${workspaceLabel(ws)}/${norm}`);
      }
      return filterSet.has(norm);
    };
    return list.filter((f) => matches(f.path) || matches(f.old_path));
  });

  const visibleFiles = createMemo(() => files().slice(0, visibleFileLimit()));
  const remainingFileCount = createMemo(() =>
    Math.max(0, files().length - visibleFiles().length),
  );

  const totals = createMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of files()) {
      const counts = fileCounts(f);
      additions += counts.additions;
      deletions += counts.deletions;
    }
    return { additions, deletions };
  });

  const hunks = createMemo<HunkRef[]>(() => {
    const out: HunkRef[] = [];
    const list = files();
    for (let fi = 0; fi < list.length; fi += 1) {
      const file = list[fi]!;
      for (let hi = 0; hi < file.hunks.length; hi += 1) {
        out.push({
          id: `${fi}:${hi}`,
          filePath: file.path,
          fileIndex: fi,
          hunkIndex: hi,
          header: file.hunks[hi]!.header,
        });
      }
    }
    return out;
  });

  const activeHunkId = createMemo(() => {
    const idx = activeHunkIndex();
    const list = hunks();
    return idx >= 0 && idx < list.length ? list[idx]!.id : null;
  });

  const allCollapsed = createMemo(() => {
    const list = files();
    if (list.length === 0) return false;
    const map = collapsedFiles();
    return list.every((f) => !!map[f.path]);
  });

  function isFileCollapsed(path: string): boolean {
    return !!collapsedFiles()[path];
  }

  function setFileCollapsed(path: string, collapsed: boolean) {
    setCollapsedFiles((prev) => {
      if (!!prev[path] === collapsed) return prev;
      if (!collapsed) {
        const { [path]: _, ...rest } = prev;
        return rest;
      }
      return { ...prev, [path]: true };
    });
  }

  function toggleFile(path: string) {
    setFileCollapsed(path, !isFileCollapsed(path));
  }

  function toggleCollapseAll() {
    const list = files();
    if (list.length === 0) return;
    if (allCollapsed()) {
      setCollapsedFiles({});
    } else {
      const next: Record<string, boolean> = {};
      for (const f of list) next[f.path] = true;
      setCollapsedFiles(next);
    }
  }

  function scrollTargetIntoView(
    target: HTMLElement | undefined,
    mode: "file" | "hunk",
  ) {
    const container = scroller;
    if (!container || !target) return;
    clearPaneScrollLock(scrollKey());
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const relTop = targetRect.top - containerRect.top;
    const relBottom = targetRect.bottom - containerRect.top;
    const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);

    if (mode === "hunk") {
      // Preserve scroll when the hunk is already comfortably inside the viewport.
      const comfortablyVisible =
        relTop >= 12 &&
        (relBottom <= container.clientHeight - 12 ||
          relTop <= container.clientHeight * 0.55);
      if (comfortablyVisible) return;
    }

    const desiredTop = Math.max(
      0,
      Math.min(maxScroll, container.scrollTop + relTop - 12),
    );
    container.scrollTop = desiredTop;
  }

  function jumpToFile(path: string) {
    const fileIndex = files().findIndex((f) => f.path === path);
    const neededExpand = fileIndex >= visibleFileLimit();
    if (neededExpand) {
      setVisibleFileLimit(fileIndex + 1);
    }
    const wasCollapsed = isFileCollapsed(path);
    if (wasCollapsed) {
      setFileCollapsed(path, false);
    }
    setActiveFilePath(path);
    const run = () => scrollTargetIntoView(fileEls.get(path), "file");
    if (wasCollapsed || neededExpand) {
      requestAnimationFrame(run);
    } else {
      run();
    }
  }

  function jumpToHunk(delta: 1 | -1) {
    const list = hunks();
    if (list.length === 0) return;
    const cur = activeHunkIndex();
    const nextIdx =
      cur < 0
        ? delta === 1
          ? 0
          : list.length - 1
        : (cur + delta + list.length) % list.length;
    const target = list[nextIdx]!;
    setActiveHunkIndex(nextIdx);
    setActiveFilePath(target.filePath);

    const neededExpand = target.fileIndex >= visibleFileLimit();
    if (neededExpand) {
      setVisibleFileLimit(target.fileIndex + 1);
    }
    const wasCollapsed = isFileCollapsed(target.filePath);
    if (wasCollapsed) {
      setFileCollapsed(target.filePath, false);
    }
    const scrollToTarget = () =>
      scrollTargetIntoView(hunkEls.get(target.id), "hunk");
    if (wasCollapsed || neededExpand) {
      requestAnimationFrame(scrollToTarget);
    } else {
      scrollToTarget();
    }
  }

  function ensureCommentFormInView(
    formEl: HTMLFormElement | undefined = commentFormEl,
  ) {
    const container = scroller;
    if (!container || !formEl || !formEl.isConnected) return;
    clearPaneScrollLock(scrollKey());
    formEl.scrollIntoView({ block: "nearest", inline: "nearest" });
    const containerRect = container.getBoundingClientRect();
    let usableBottom = containerRect.bottom - 12;
    const scope = container.closest(".workbench") ?? document;
    const composeFab = scope.querySelector<HTMLElement>(
      "[data-floating-composer-toggle], .float-button",
    );
    if (composeFab) {
      const fabRect = composeFab.getBoundingClientRect();
      if (
        fabRect.width > 0 &&
        fabRect.height > 0 &&
        fabRect.top > containerRect.top
      ) {
        usableBottom = Math.min(usableBottom, fabRect.top - 12);
      }
    }
    const formRect = formEl.getBoundingClientRect();
    if (formRect.bottom > usableBottom) {
      container.scrollTop += formRect.bottom - usableBottom;
    } else if (formRect.top < containerRect.top + 12) {
      container.scrollTop -= containerRect.top + 12 - formRect.top;
    }
  }

  function scheduleEnsureCommentFormInView(
    formEl: HTMLFormElement | undefined = commentFormEl,
  ) {
    if (commentScrollRaf) cancelAnimationFrame(commentScrollRaf);
    commentScrollRaf = requestAnimationFrame(() => {
      commentScrollRaf = 0;
      ensureCommentFormInView(formEl ?? commentFormEl);
    });
  }

  createEffect(() => {
    const mode = effectiveMode();
    const anchor = commentingAnchor();
    if (mode && anchor) {
      scheduleEnsureCommentFormInView();
    }
  });

  onMount(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth);
      if (scroller) setContainerWidth(scroller.clientWidth);
      if (commentingAnchor()) {
        scheduleEnsureCommentFormInView();
      }
    };
    window.addEventListener("resize", onResize);
    onCleanup(() => {
      window.removeEventListener("resize", onResize);
      if (commentScrollRaf) {
        cancelAnimationFrame(commentScrollRaf);
        commentScrollRaf = 0;
      }
    });

    if (scroller && typeof ResizeObserver !== "undefined") {
      setContainerWidth(scroller.clientWidth);
      const ro = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect.width ?? scroller?.clientWidth ?? 0;
        setContainerWidth(width);
        if (commentingAnchor()) {
          scheduleEnsureCommentFormInView();
        }
      });
      ro.observe(scroller);
      onCleanup(() => ro.disconnect());
    }

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || isImeEvent(ev)) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
      if (ev.key !== "n" && ev.key !== "p") return;
      if (!scroller?.isConnected || scroller.offsetParent === null) return;
      if (isRecordingShortcut() || isInNonNavigableContext(ev.target)) return;
      if (hunks().length === 0) return;
      ev.preventDefault();
      ev.stopPropagation();
      jumpToHunk(ev.key === "n" ? 1 : -1);
    };
    window.addEventListener("keydown", onKeyDown);
    onCleanup(() => window.removeEventListener("keydown", onKeyDown));
  });

  function openCommentBox(anchor: CommentAnchor) {
    if (isStale()) return;
    if (commentingAnchor()?.key === anchor.key) {
      setCommentingAnchor(null);
      setCommentText("");
    } else {
      setCommentingAnchor(anchor);
      setCommentText("");
      window.dispatchEvent(
        new CustomEvent("pt-pin-tab", {
          detail: {
            session_key: p.view.session_key,
            pane_id: p.pane.id,
          },
        }),
      );
    }
  }

  function submitLineComment(
    ev: Event,
    shortLabel: string,
    origin: string,
    text: string,
  ) {
    ev.preventDefault();
    if (isStale()) return;
    const note = commentText().trim();
    if (!note) return;
    window.dispatchEvent(
      new CustomEvent("pt-insert-reference", {
        detail: {
          session_key: p.view.session_key,
          reference: {
            uid: crypto.randomUUID(),
            title: shortLabel,
            text,
            note,
            pane: p.pane.id,
            anchor: origin,
          },
        },
      }),
    );
    setCommentingAnchor(null);
    setCommentText("");
  }

  function renderCommentForm(
    shortLabel: string,
    origin: string,
    text: string,
  ) {
    return (
      <form
        ref={(el) => {
          commentFormEl = el;
          onCleanup(() => {
            if (commentFormEl === el) commentFormEl = undefined;
          });
          scheduleEnsureCommentFormInView(el);
        }}
        class="diff-comment-form row"
        data-diff-comment-form
        onSubmit={(ev) => submitLineComment(ev, shortLabel, origin, text)}
      >
        <input
          ref={(el) => {
            queueMicrotask(() => {
              if (el.isConnected) el.focus({ preventScroll: true });
            });
          }}
          type="text"
          class="fill"
          aria-label={`Line comment for ${shortLabel}`}
          placeholder={`Comment on ${shortLabel}…`}
          value={commentText()}
          onInput={(ev) => setCommentText(ev.currentTarget.value)}
          onKeyDown={(ev) => {
            if (ev.defaultPrevented || isImeEvent(ev)) return;
            if (ev.key === "Escape") {
              ev.preventDefault();
              ev.stopPropagation();
              setCommentingAnchor(null);
              setCommentText("");
            }
          }}
          autofocus
        />
        <button type="submit" class="primary">
          Add to prompt
        </button>
        <button
          type="button"
          onClick={() => {
            setCommentingAnchor(null);
            setCommentText("");
          }}
        >
          Cancel
        </button>
      </form>
    );
  }

  function lineMeta(
    filePath: string,
    revLabel: string,
    side: "old" | "new" | "ctx",
    lineNum: number | null,
  ) {
    const lnPart = lineNum != null ? ` L${lineNum}` : "";
    const ws = loadedWorkspace();
    const wsPrefix = ws ? `${workspaceLabel(ws)} · ` : "";
    return {
      origin: `${wsPrefix}${revLabel} · ${filePath} ${side}${lnPart}`,
      shortLabel: ws
        ? `${workspaceLabel(ws)}/${filePath} (${side}${lnPart} · ${revLabel})`
        : `${filePath} (${side}${lnPart} · ${revLabel})`,
    };
  }

  function renderSplitCell(
    col: "left" | "right",
    line: DiffLineEntry | null,
    lineKey: string,
    filePath: string,
    revLabel: string,
  ) {
    const side: "old" | "new" = col === "left" ? "old" : "new";
    const lineNum = col === "left" ? (line?.old_line ?? null) : (line?.new_line ?? null);
    const meta = line ? lineMeta(filePath, revLabel, side, lineNum) : null;
    const cls = !line
      ? "empty"
      : col === "left"
        ? line.kind === "del"
          ? "del"
          : "ctx"
        : line.kind === "add"
          ? "add"
          : "ctx";
    const sign = !line
      ? " "
      : col === "left"
        ? line.kind === "del"
          ? "-"
          : " "
        : line.kind === "add"
          ? "+"
          : " ";
    return (
      <div
        class={`diff-split-cell ${col} ${cls}`}
        data-origin={meta?.origin}
        data-diff-side={line ? side : undefined}
        data-diff-line={line ? (lineNum ?? "") : undefined}
      >
        <Show when={line}>
          {(ln) => (
            <>
              <button
                type="button"
                class="diff-comment-btn"
                data-diff-comment-btn
                disabled={isStale()}
                title={`Comment on ${meta!.shortLabel}`}
                aria-label={`Comment on ${meta!.shortLabel}`}
                onClick={(ev) => {
                  ev.stopPropagation();
                  openCommentBox({
                    key: lineKey,
                    filePath,
                    revLabel,
                    side,
                    lineNumber: lineNum,
                    text: ln().text,
                  });
                }}
              >
                +
              </button>
              <span class="ln">{lineNum ?? ""}</span>
              <span class="sign">{sign}</span>
              <span class="diff-text">{ln().text}</span>
            </>
          )}
        </Show>
      </div>
    );
  }

  function renderDiffLines(
    lines: () => DiffLineEntry[],
    filePath: string,
    revLabel: string,
  ) {
    return (
      <Show
        when={effectiveMode() === "split"}
        fallback={
          <For each={lines()}>
            {(l) => {
              const lineClass = l.kind === "context" ? "ctx" : l.kind;
              const side =
                l.kind === "del" ? "old" : l.kind === "add" ? "new" : "ctx";
              const lineNum =
                l.kind === "del" ? l.old_line : (l.new_line ?? l.old_line);
              const { origin, shortLabel } = lineMeta(filePath, revLabel, side, lineNum);
              const keySide: "old" | "new" =
                l.kind === "del" ? "old" : l.new_line != null ? "new" : "old";
              const lineKey = commentLineKey(filePath, keySide, lineNum);
              const altOldKey =
                l.kind === "context" && l.old_line != null
                  ? commentLineKey(filePath, "old", l.old_line)
                  : null;
              const activeAnchor = () => {
                const a = commentingAnchor();
                if (!a) return null;
                if (a.key === lineKey || (altOldKey !== null && a.key === altOldKey)) {
                  return a;
                }
                return null;
              };
              return (
                <>
                  <div
                    class={`diff-line ${lineClass}`}
                    data-origin={origin}
                    data-diff-side={side}
                    data-diff-line={lineNum ?? ""}
                  >
                    <button
                      type="button"
                      class="diff-comment-btn"
                      data-diff-comment-btn
                      disabled={isStale()}
                      title={`Comment on ${shortLabel}`}
                      aria-label={`Comment on ${shortLabel}`}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        openCommentBox(
                          activeAnchor() ?? {
                            key: lineKey,
                            filePath,
                            revLabel,
                            side,
                            lineNumber: lineNum,
                            text: l.text,
                          },
                        );
                      }}
                    >
                      +
                    </button>
                    <span class="ln">{lineNum ?? ""}</span>
                    <span class="sign">
                      {l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}
                    </span>
                    <span class="diff-text">{l.text}</span>
                  </div>
                  <Show when={activeAnchor()} keyed>
                    {(anchor) => {
                      const meta = lineMeta(
                        anchor.filePath,
                        anchor.revLabel,
                        anchor.side,
                        anchor.lineNumber,
                      );
                      return renderCommentForm(
                        meta.shortLabel,
                        meta.origin,
                        anchor.text,
                      );
                    }}
                  </Show>
                </>
              );
            }}
          </For>
        }
      >
        <div class="diff-split-table" data-diff-split-table>
          <For each={buildSplitRows(lines())}>
            {(row) => {
              const leftKey = row.left
                ? commentLineKey(filePath, "old", row.left.old_line)
                : "";
              const rightKey = row.right
                ? commentLineKey(filePath, "new", row.right.new_line)
                : "";
              const activeAnchor = () => {
                const a = commentingAnchor();
                if (!a) return null;
                if (
                  (row.left && a.key === leftKey) ||
                  (row.right && a.key === rightKey)
                ) {
                  return a;
                }
                return null;
              };
              return (
                <>
                  <div class="diff-split-row" data-diff-split-row>
                    {renderSplitCell("left", row.left, leftKey, filePath, revLabel)}
                    {renderSplitCell("right", row.right, rightKey, filePath, revLabel)}
                  </div>
                  <Show when={activeAnchor()} keyed>
                    {(anchor) => {
                      const meta = lineMeta(
                        anchor.filePath,
                        anchor.revLabel,
                        anchor.side,
                        anchor.lineNumber,
                      );
                      return renderCommentForm(
                        meta.shortLabel,
                        meta.origin,
                        anchor.text,
                      );
                    }}
                  </Show>
                </>
              );
            }}
          </For>
        </div>
      </Show>
    );
  }

  function selectPreset(next: DiffPresetId) {
    setPreset(next);
    if (next === "custom") {
      queueMicrotask(() => {
        revInputEl?.focus();
        revInputEl?.select();
      });
      return;
    }
    if (next === "custom_range") {
      const cur = spec();
      if (cur.kind === "range") {
        setFromRev(cur.from);
        setToRev(cur.to);
      } else if (cur.kind === "working_copy") {
        setFromRev("@-");
        setToRev("@");
      }
      queueMicrotask(() => {
        if (
          fromInputEl &&
          document.activeElement?.getAttribute("data-diff-to-input") === null
        ) {
          fromInputEl.focus();
          fromInputEl.select();
        }
      });
      return;
    }
    const found = DIFF_PRESETS.find((item) => item.id === next);
    if (!found) return;
    edit(found.revText);
    apply({ ...found.spec });
  }

  function selectWorkspace(next: string) {
    if (next === workspace()) return;
    batch(() => {
      setWorkspace(next);
      setFilterPaths([]);
      setFilterBanner("");
    });
    clearDiffFilterRequest(p.view.session_key);
  }

  function onRevInput(val: string) {
    edit(val);
    setPreset(matchPresetForText(val) ?? "custom");
  }

  function submit(e: Event) {
    e.preventDefault();
    if (preset() === "custom_range") {
      const rangeSpec = resolveRangeInputSpec(fromRev(), toRev());
      if (!rangeSpec) return;
      apply(rangeSpec);
      return;
    }
    const resolved = resolveRevsetInputSpec(revision());
    if (!resolved) return;
    setPreset(resolved.preset);
    apply(resolved.spec);
  }

  return (
    <div
      class="scroll document diff-viewer"
      ref={scroller}
      data-diff-viewer
      data-diff-preferred-mode={preferredMode()}
      data-diff-effective-mode={effectiveMode()}
      data-diff-narrow-fallback={narrowFallback() ? "true" : "false"}
      data-diff-loading={isStale() ? "true" : "false"}
      data-diff-loaded-workspace={loadedWorkspace() ?? ""}
    >
      <div class="doc-inner">
        <form
          class="diff-compare-bar diff-rev-form"
          data-diff-compare-bar
          onSubmit={submit}
        >
          <select
            class="diff-preset-select"
            data-diff-preset
            aria-label="Comparison preset"
            value={preset()}
            onChange={(e) => selectPreset(e.currentTarget.value as DiffPresetId)}
          >
            <For each={DIFF_PRESETS}>
              {(item) => <option value={item.id}>{item.label}</option>}
            </For>
            <option value="custom">Revision or range…</option>
            <option value="custom_range">Custom endpoints (--from / --to)…</option>
          </select>
          <Show when={workspaces().length > 0 || workspace() !== ""}>
            <select
              class="diff-workspace-select"
              data-diff-workspace
              aria-label="Workspace"
              value={workspace()}
              onFocus={() => void refreshWorkspaces()}
              onChange={(e) => selectWorkspace(e.currentTarget.value)}
            >
              <option value="" selected={workspace() === ""}>
                Repo root
              </option>
              <For each={workspaces()}>
                {(ws) => (
                  <option value={ws} selected={workspace() === ws}>
                    {workspaceLabel(ws)}
                  </option>
                )}
              </For>
            </select>
          </Show>
          <div
            class="diff-custom-group"
            data-diff-custom-mode={
              preset() === "custom_range" ? "range" : "revset"
            }
          >
            <Show
              when={preset() === "custom_range"}
              fallback={
                <input
                  ref={revInputEl}
                  class="mono jj-rev-input"
                  data-diff-rev-input
                  aria-label="Revision or revset"
                  value={revision()}
                  onInput={(e) => onRevInput(e.currentTarget.value)}
                  placeholder="Commit, revset, A..B or A...B"
                  required
                />
              }
            >
              <input
                ref={fromInputEl}
                class="mono jj-rev-input jj-range-input"
                data-diff-from-input
                aria-label="From revision (--from)"
                value={fromRev()}
                onInput={(e) => setFromRev(e.currentTarget.value)}
                placeholder="from"
                required
              />
              <span class="diff-range-sep muted" aria-hidden="true">
                →
              </span>
              <input
                class="mono jj-rev-input jj-range-input"
                data-diff-to-input
                aria-label="To revision (--to)"
                value={toRev()}
                onInput={(e) => setToRev(e.currentTarget.value)}
                placeholder="to"
                required
              />
            </Show>
            <button type="submit" class="primary">
              Compare
            </button>
          </div>
        </form>

        <Show when={isFiltered()}>
          <div class="diff-filter-banner" data-diff-filter-banner role="status">
            <span class="diff-filter-label">{activeFilterBanner()}</span>
            <Show when={diffDoc()}>
              <span class="diff-filter-count muted">
                Showing {files().length} of {allFiles().length}
              </span>
            </Show>
            <button
              type="button"
              class="diff-filter-clear"
              data-diff-clear-filter
              onClick={clearFilter}
            >
              Show all files
            </button>
          </div>
        </Show>

        <Show
          when={!diffError()}
          fallback={
            <Show
              when={isDiffTooLarge()}
              fallback={
                <div class="diff-error" data-diff-error role="alert">
                  <div class="diff-error-title">Diff failed</div>
                  <pre class="diff-error-detail mono">{diffError()}</pre>
                </div>
              }
            >
              <div
                class="diff-error diff-too-large"
                data-diff-error
                data-diff-too-large
                data-diff-stale={isStale() ? "true" : "false"}
                role={isStale() ? "status" : "alert"}
              >
                <div class="diff-error-title">
                  {isStale() ? "Loading diff…" : "Diff too large to display"}
                </div>
                <p class="diff-error-detail">
                  {isStale()
                    ? "Fetching diff for the selected workspace…"
                    : diffTooLargeDetail()}
                </p>
                <div class="diff-error-actions">
                  <button
                    type="button"
                    class="primary"
                    data-open-in-editor
                    data-diff-open-in-editor
                    disabled={isStale() || diffIsRemote() || !diffProjectRoot()}
                    title={
                      diffIsRemote()
                        ? "Not available over SSH yet"
                        : "Open in editor"
                    }
                    onClick={() => void openDiffInEditor()}
                  >
                    Open in editor
                  </button>
                  <button
                    type="button"
                    data-open-in-terminal
                    data-diff-open-in-terminal
                    disabled={isStale() || diffIsRemote() || !diffProjectRoot()}
                    title={
                      diffIsRemote()
                        ? "Not available over SSH yet"
                        : "Open in terminal"
                    }
                    onClick={() => void openDiffInTerminal()}
                  >
                    Open in terminal
                  </button>
                  <button
                    type="button"
                    data-diff-copy-path
                    disabled={isStale() || !diffCopyTarget()}
                    title="Copy path"
                    onClick={() => void copyDiffPath()}
                  >
                    {copiedDiffPath() ? "Copied" : "Copy path"}
                  </button>
                </div>
                <Show when={externalOpenError()}>
                  <p class="error">{externalOpenError()}</p>
                </Show>
              </div>
            </Show>
          }
        >
          <Show when={diffDoc()}>
            {(d) => (
              <>
                <div
                  class="diff-toolbar"
                  data-diff-toolbar
                  data-diff-snapshot-only={d().snapshot_only ? "true" : "false"}
                >
                  <div class="diff-toolbar-meta">
                    <span class="diff-spec-label">{d().spec_label}</span>
                    <Show when={files().length > 0}>
                      <span class="muted">·</span>
                      <span class="muted" data-diff-file-count>
                        {files().length} {files().length === 1 ? "file" : "files"}
                      </span>
                      <span class="diff-counts mono">
                        <span class="diff-add">+{totals().additions}</span>{" "}
                        <span class="diff-del">−{totals().deletions}</span>
                      </span>
                    </Show>
                    <Show when={isStale()}>
                      <span
                        class="diff-loading muted"
                        data-diff-loading-indicator
                        role="status"
                      >
                        Loading…
                      </span>
                    </Show>
                  </div>
                  <Show when={files().length > 0}>
                    <div class="diff-toolbar-actions">
                      <div
                        class="diff-mode-toggle"
                        role="group"
                        aria-label="Diff layout"
                        data-diff-mode-toggle
                      >
                        <button
                          type="button"
                          class="diff-mode-btn"
                          classList={{ active: preferredMode() === "unified" }}
                          data-diff-mode-btn="unified"
                          aria-pressed={preferredMode() === "unified"}
                          onClick={() => selectMode("unified")}
                        >
                          Unified
                        </button>
                        <button
                          type="button"
                          class="diff-mode-btn"
                          classList={{
                            active: preferredMode() === "split",
                            fallback: narrowFallback(),
                          }}
                          data-diff-mode-btn="split"
                          aria-pressed={preferredMode() === "split"}
                          title={
                            narrowFallback()
                              ? "Split view uses Unified automatically in narrow layouts"
                              : "Side-by-side diff"
                          }
                          onClick={() => selectMode("split")}
                        >
                          Split
                          <Show when={narrowFallback()}>
                            <span class="diff-mode-auto"> (auto)</span>
                          </Show>
                        </button>
                      </div>
                      <div class="diff-hunk-nav" role="group" aria-label="Hunk navigation">
                        <button
                          type="button"
                          class="diff-tool-btn"
                          data-diff-prev-hunk
                          disabled={hunks().length === 0}
                          title="Previous hunk (p)"
                          aria-label="Previous hunk (p)"
                          onClick={() => jumpToHunk(-1)}
                        >
                          <ChevronUp />
                          <kbd>p</kbd>
                        </button>
                        <span class="diff-hunk-counter mono muted" data-diff-hunk-counter>
                          {activeHunkIndex() >= 0
                            ? `${activeHunkIndex() + 1}/${hunks().length}`
                            : `${hunks().length} ${hunks().length === 1 ? "hunk" : "hunks"}`}
                        </span>
                        <button
                          type="button"
                          class="diff-tool-btn"
                          data-diff-next-hunk
                          disabled={hunks().length === 0}
                          title="Next hunk (n)"
                          aria-label="Next hunk (n)"
                          onClick={() => jumpToHunk(1)}
                        >
                          <ChevronDown />
                          <kbd>n</kbd>
                        </button>
                      </div>
                      <button
                        type="button"
                        class="diff-tool-btn"
                        data-diff-collapse-all
                        aria-pressed={allCollapsed()}
                        onClick={toggleCollapseAll}
                      >
                        <Show when={allCollapsed()} fallback={<ChevronsDownUp />}>
                          <ChevronsUpDown />
                        </Show>
                        <span>{allCollapsed() ? "Expand all" : "Collapse all"}</span>
                      </button>
                    </div>
                  </Show>
                </div>

                <Show when={files().length > 0}>
                  <nav
                    class="diff-file-list"
                    data-diff-file-list
                    aria-label="Changed files"
                  >
                    <For each={files()}>
                      {(f) => {
                        const meta = statusMeta(f.status);
                        const counts = fileCounts(f);
                        const label = displayFilePath(f);
                        return (
                          <button
                            type="button"
                            class="diff-file-list-item"
                            classList={{
                              active: activeFilePath() === f.path,
                              collapsed: isFileCollapsed(f.path),
                            }}
                            data-diff-file-item={f.path}
                            onClick={() => jumpToFile(f.path)}
                            title={`${meta.label}: ${label}`}
                          >
                            <span
                              class={`diff-status ${meta.cls}`}
                              data-diff-status={meta.cls}
                              aria-label={meta.label}
                            >
                              {meta.code}
                            </span>
                            <span class="diff-file-item-path mono truncate">
                              {label}
                            </span>
                            <Show
                              when={f.is_binary}
                              fallback={
                                <span class="diff-counts mono">
                                  <span class="diff-add">+{counts.additions}</span>{" "}
                                  <span class="diff-del">−{counts.deletions}</span>
                                </span>
                              }
                            >
                              <span
                                class="diff-binary-badge mono"
                                data-diff-binary-badge
                              >
                                Binary
                              </span>
                            </Show>
                          </button>
                        );
                      }}
                    </For>
                  </nav>
                </Show>

                <For
                  each={visibleFiles()}
                  fallback={
                    <p
                      class={isFiltered() ? "muted" : undefined}
                      data-diff-filtered-empty={isFiltered() ? "true" : undefined}
                    >
                      {isFiltered()
                        ? "No working-copy changes for these files"
                        : "No differences"}
                    </p>
                  }
                >
                  {(f, fi) => {
                    const meta = statusMeta(f.status);
                    const counts = fileCounts(f);
                    const label = displayFilePath(f);
                    const collapsed = () => isFileCollapsed(f.path);
                    return (
                      <section
                        class="diff-file"
                        classList={{ collapsed: collapsed() }}
                        data-diff-file={f.path}
                        data-collapsed={collapsed() ? "true" : "false"}
                        ref={(el) => {
                          fileEls.set(f.path, el);
                          onCleanup(() => {
                            if (fileEls.get(f.path) === el) {
                              fileEls.delete(f.path);
                            }
                          });
                        }}
                      >
                        <button
                          type="button"
                          class="diff-file-head"
                          data-diff-file-toggle={f.path}
                          aria-expanded={!collapsed()}
                          onClick={() => toggleFile(f.path)}
                        >
                          <span class="diff-file-chevron">
                            <Show when={collapsed()} fallback={<ChevronDown />}>
                              <ChevronRight />
                            </Show>
                          </span>
                          <span
                            class={`diff-status ${meta.cls}`}
                            data-diff-status={meta.cls}
                            title={meta.label}
                          >
                            {meta.code}
                          </span>
                          <span class="diff-file-path mono truncate">
                            {label}
                          </span>
                          <Show
                            when={f.is_binary}
                            fallback={
                              <span class="diff-counts mono">
                                <span class="diff-add">+{counts.additions}</span>{" "}
                                <span class="diff-del">−{counts.deletions}</span>
                              </span>
                            }
                          >
                            <span
                              class="diff-binary-badge mono"
                              data-diff-binary-badge
                            >
                              Binary
                            </span>
                          </Show>
                        </button>

                        <Show when={!collapsed()}>
                          <div class="diff-file-body" data-diff-file-body={f.path}>
                            <Show when={f.truncated_reason}>
                              <div class="muted" data-diff-truncated={f.path}>{f.truncated_reason}</div>
                            </Show>
                            <Show when={f.mode_changed}>
                              <div class="muted">File mode changed</div>
                            </Show>
                            <Show
                              when={
                                !f.hunks.length &&
                                !f.is_binary &&
                                !f.truncated_reason &&
                                (f.status === "renamed" ||
                                  f.status === "copied" ||
                                  !f.mode_changed)
                              }
                            >
                              <div class="muted">
                                {f.status === "renamed"
                                  ? "File renamed without content changes"
                                  : f.status === "copied"
                                    ? "File copied without content changes"
                                    : f.status === "deleted"
                                      ? "Empty file deleted"
                                      : "Empty file added"}
                              </div>
                            </Show>
                            <Show
                              when={f.is_binary}
                              fallback={
                                <For each={f.hunks}>
                                  {(h, hi) => {
                                    const hunkId = () => `${fi()}:${hi()}`;
                                    const isActiveHunk = () =>
                                      activeHunkId() === hunkId();
                                    const gap = () => gapDescriptor(f, hi());
                                    const gapState = () => {
                                      const g = gap();
                                      return g ? expandedGaps()[g.key] : undefined;
                                    };
                                    const renderExpanderBar = () => {
                                      const g = gap();
                                      if (!g || g.remaining <= 0) return null;
                                      const state = gapState();
                                      const count = g.fetchCount;
                                      const showStep = g.remaining > EXPAND_STEP;
                                      const showExpandAll = g.remaining <= MAX_EXPAND_ALL_GAP;
                                      const stepLabel = state?.loading
                                        ? "Loading context…"
                                        : `Show ${count} more ${count === 1 ? "line" : "lines"}`;
                                      const expandAllLabel =
                                        state?.loading && !showStep
                                          ? "Loading context…"
                                          : `Expand all (${g.remaining} ${g.remaining === 1 ? "line" : "lines"})`;
                                      return (
                                        <div class="diff-expand-wrap">
                                          <div class="diff-expand-actions">
                                            <Show when={showStep}>
                                              <button
                                                type="button"
                                                class="diff-expand-bar"
                                                data-diff-expand={g.key}
                                                disabled={state?.loading}
                                                onClick={() => void expandGap(f, hi(), false)}
                                              >
                                                <UnfoldVertical />
                                                <span>{stepLabel}</span>
                                              </button>
                                            </Show>
                                            <Show when={showExpandAll}>
                                              <button
                                                type="button"
                                                class="diff-expand-bar diff-expand-all"
                                                data-diff-expand-all={g.key}
                                                disabled={state?.loading}
                                                onClick={() => void expandGap(f, hi(), true)}
                                              >
                                                <Show when={!showStep}>
                                                  <UnfoldVertical />
                                                </Show>
                                                <span>{expandAllLabel}</span>
                                              </button>
                                            </Show>
                                          </div>
                                          <Show when={state?.error}>
                                            {(err) => (
                                              <span
                                                class="diff-expand-error error"
                                                data-diff-expand-error
                                              >
                                                {err()}
                                              </span>
                                            )}
                                          </Show>
                                        </div>
                                      );
                                    };
                                    const renderExpandedBlock = () => {
                                      const state = gapState();
                                      if (!state || state.lines.length === 0)
                                        return null;
                                      return (
                                        <pre
                                          class="diff-hunk diff-expanded-context"
                                          data-diff-expanded-context={`${f.path}:${hi()}`}
                                        >
                                          {renderDiffLines(
                                            () => state.lines,
                                            f.path,
                                            d().spec_label,
                                          )}
                                        </pre>
                                      );
                                    };
                                    return (
                                      <>
                                        <Show when={gap()?.direction === "up"}>
                                          {renderExpanderBar()}
                                          {renderExpandedBlock()}
                                        </Show>
                                        <Show when={gap()?.direction === "down"}>
                                          {renderExpandedBlock()}
                                          {renderExpanderBar()}
                                        </Show>
                                        <pre
                                          class="diff-hunk"
                                          classList={{
                                            "active-hunk": isActiveHunk(),
                                            "is-split": effectiveMode() === "split",
                                          }}
                                          data-diff-hunk-id={hunkId()}
                                          data-active-hunk={
                                            isActiveHunk() ? "true" : undefined
                                          }
                                          data-origin={
                                            loadedWorkspace()
                                              ? `${workspaceLabel(loadedWorkspace()!)}/${f.path} ${h.header}`
                                              : `${f.path} ${h.header}`
                                          }
                                          ref={(el) => {
                                            const id = hunkId();
                                            hunkEls.set(id, el);
                                            onCleanup(() => {
                                              if (hunkEls.get(id) === el) {
                                                hunkEls.delete(id);
                                              }
                                            });
                                          }}
                                        >
                                          <span class="muted diff-hunk-header">
                                            {h.header}
                                          </span>
                                          {renderDiffLines(
                                            () => h.lines,
                                            f.path,
                                            d().spec_label,
                                          )}
                                        </pre>
                                      </>
                                    );
                                  }}
                                </For>
                              }
                            >
                              <div
                                class="diff-binary-body muted"
                                data-diff-binary-body={f.path}
                              >
                                Binary file — diff not shown
                              </div>
                            </Show>
                          </div>
                        </Show>
                      </section>
                    );
                  }}
                </For>
                <Show when={remainingFileCount() > 0}>
                  <div class="diff-more-files" data-diff-more-files>
                    <button
                      type="button"
                      class="diff-tool-btn"
                      data-diff-show-more-files
                      onClick={() =>
                        setVisibleFileLimit((n) => n + VISIBLE_FILES_STEP)
                      }
                    >
                      Show {Math.min(VISIBLE_FILES_STEP, remainingFileCount())}{" "}
                      more{" "}
                      {Math.min(VISIBLE_FILES_STEP, remainingFileCount()) === 1
                        ? "file"
                        : "files"}
                    </button>
                    <Show when={remainingFileCount() > VISIBLE_FILES_STEP}>
                      <button
                        type="button"
                        class="diff-tool-btn"
                        data-diff-show-all-files
                        onClick={() => setVisibleFileLimit(files().length)}
                      >
                        Show all {files().length} files
                      </button>
                    </Show>
                    <span class="muted">
                      Showing {visibleFiles().length} of {files().length} files
                    </span>
                  </div>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </div>
    </div>
  );
}
