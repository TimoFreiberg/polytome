import { useSessionEvidence } from "./sessionEvidence";
import { formatError, formatErrorDetails } from "./formatError";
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
  untrack,
} from "solid-js";
import { Portal } from "solid-js/web";
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  ChevronsUpDown,
  Copy,
  CornerDownRight,
  ExternalLink,
  Folder,
  FolderOpen,
  GitCommitHorizontal,
  MessageSquare,
  PanelLeft,
  Pencil,
  Search,
  SlidersHorizontal,
  Trash2,
  UnfoldVertical,
  WrapText,
  X,
} from "lucide-solid";
import type {
  VcsCommitSummary,
  VcsDiffDocument,
  VcsDiffSpec,
} from "./bridge-contract";
import { RetainedDiffPreviewView, editKindBadge } from "./Transcript";
import {
  computeDiffFileFingerprint,
  computeDiffHunkKey,
  diffReviewStateKey,
  displayDiffFilePath,
  findDiffTreeAncestorDirIds,
  flattenVisibleDiffTree,
  nextDiffTreeAction,
  reconcileDiffReviewState,
  resolveActiveHunkIndex,
  sanitizePersistedExpandedGaps,
  splitDiffDisplayPath,
  type ActiveDiffHunkTarget,
  type DiffReviewStateSnapshot,
  type DiffTreeNode,
  type PersistedDiffExpandedGap,
} from "./diffHelpers";
import {
  resolveTurnScope,
  shouldClearTurnFilterForSpec,
  shouldSyncRangeCommits,
  turnScopeOptionLabel,
  type TurnDiffScope,
} from "./turnDiff";
import { RpcCallError } from "./transport";
import { writeClipboard } from "./model";
import { hasOpenModal } from "./Modal";
import { isEditableTarget, isImeEvent, isRecordingShortcut } from "./keys";
import { registerInteractionScope } from "./interactionScope";
import { registerPaneHandle } from "./paneRouter";
import {
  clearPaneScrollLock,
  usePaneScrollMemory,
  type DocumentProps,
} from "./Documents";
import { Select, type SelectOption } from "./Select";
import { CommentEditor } from "./CommentEditor";
import {
  clearCommentDraft,
  getCommentDraft,
  recordCommentDraftEdit,
  trayCommentDraftKey,
} from "./drafts";
import {
  addReference,
  buildDiffReferenceLabels,
  diffComparisonScopeKey,
  formatDiffLineRange,
  getSessionReferences,
  reanchorDiffReferences,
  removeReference,
  updateReference,
  type DiffAnchor,
  type ReferenceItem,
} from "./references";
import {
  computeWordDiff,
  getCachedDiffLanguage,
  highlightLines,
  isAutoCollapsedFile,
  loadDiffLanguage,
  mergeSyntaxAndWordSpans,
  type RenderedSpan,
  type WordDiffSpan,
} from "./diff-highlight";

type DiffFileEntry = VcsDiffDocument["files"][number];
type DiffHunkEntry = DiffFileEntry["hunks"][number];
type DiffLineEntry = DiffHunkEntry["lines"][number];
type DisplayDiffLine = DiffLineEntry & {
  /** Present when a whitespace-only diff line is collapsed into context in ignore-whitespace mode. */
  wsCollapsed?: "new" | "old";
  /** Original old-side text when a whitespace-only replacement is collapsed into context. */
  oldText?: string;
};
type DisplayDiffHunk = {
  header: string;
  lines: DisplayDiffLine[];
  origHunkIndex: number;
};
type DiffFindMatch = {
  index: number;
  fileIndex: number;
  filePath: string;
  hunkIndex: number;
  blockId: string;
  lineIdx: number;
  start: number;
  end: number;
  /** When set, restricts this match to the left ("old") or right ("new") split cell. */
  side?: "old" | "new";
};
type DiffViewMode = "auto" | "unified" | "split";
type EffectiveDiffMode = "unified" | "split";
type BuiltinDiffPresetId = "working_copy" | "parent_to_wc" | "trunk_to_wc";
type DiffPresetId = BuiltinDiffPresetId | "custom" | "custom_range";
type DiffFetchResult =
  | {
      ok: true;
      doc: VcsDiffDocument;
      workspace: string | null;
      spec: VcsDiffSpec;
    }
  | {
      ok: false;
      error: string;
      errorCode: string | null;
      tooLarge: { bytes: number; limitBytes: number } | null;
      workspace: string | null;
      spec: VcsDiffSpec;
    };

export interface DiffFilterRequest {
  paths: string[];
  banner: string;
  workspace?: string | null;
  turnScope?: TurnDiffScope;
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
        turnScope: req.turnScope,
        seq: ++diffFilterSeq,
      },
    };
  });
}

export function clearDiffFilterRequest(sessionKey: string) {
  setDiffFilterRequest(sessionKey, null);
}

function syncDiffFilterRequest(
  sessionKey: string,
  req: Omit<DiffFilterRequest, "seq">,
) {
  setDiffFilterMap((prev) => {
    const existing = prev[sessionKey];
    if (!existing || existing.turnScope !== req.turnScope) return prev;
    const nextWorkspace = req.workspace ?? null;
    const samePaths =
      existing.paths.length === req.paths.length &&
      existing.paths.every((v, i) => v === req.paths[i]);
    if (
      samePaths &&
      existing.banner === req.banner &&
      (existing.workspace ?? null) === nextWorkspace
    ) {
      return prev;
    }
    return {
      ...prev,
      [sessionKey]: {
        paths: [...req.paths],
        banner: req.banner,
        workspace: nextWorkspace,
        turnScope: req.turnScope,
        seq: existing.seq,
      },
    };
  });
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

function parseDiffFetchError(err: unknown): {
  error: string;
  errorCode: string | null;
  tooLarge: { bytes: number; limitBytes: number } | null;
} {
  const details = formatErrorDetails(err);
  const error = details.message;
  let errorCode: string | null = details.code ?? null;
  let tooLarge: { bytes: number; limitBytes: number } | null = null;
  if (err instanceof RpcCallError) {
    errorCode = err.code;
    if (err.code === "diff_too_large" && err.raw && typeof err.raw === "object") {
      const raw = err.raw as Record<string, unknown>;
      if (typeof raw.bytes === "number" && typeof raw.limit_bytes === "number") {
        tooLarge = { bytes: raw.bytes, limitBytes: raw.limit_bytes };
      }
    }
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

type DiffSelectionDraft = {
  key: string;
  sessionKey: string;
  workspace: string | null;
  filePath: string;
  revLabel: string;
  side: "old" | "new" | "ctx";
  startLine: number | null;
  endLine: number | null;
  lines: string[];
  beforeText?: string;
  afterText?: string;
};

const [diffDraftNotes, setDiffDraftNotes] = createSignal<
  Record<string, string>
>({});

function diffCommentDraftKey(draft: DiffSelectionDraft): string {
  // Keep the selected source out of persisted keys while distinguishing
  // successive working-copy edits at the same line numbers.
  const source = draft.lines.join("\n");
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < source.length; i++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(source.charCodeAt(i))) * 0x100000001b3n);
  }
  return JSON.stringify([
    draft.sessionKey,
    draft.workspace ?? "",
    draft.filePath,
    draft.revLabel,
    draft.side,
    draft.startLine,
    draft.endLine,
    hash.toString(16),
  ]);
}

function getDiffDraftNote(key: string): string {
  const local = diffDraftNotes()[key];
  return local !== undefined ? local : getCommentDraft("diff:" + key);
}

function setDiffDraftNote(key: string, value: string) {
  setDiffDraftNotes((prev) => {
    if (value === "") {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    }
    if (prev[key] === value) return prev;
    return { ...prev, [key]: value };
  });
  recordCommentDraftEdit("diff:" + key, value);
}

function clearDiffDraftNote(key: string) {
  setDiffDraftNotes((prev) => {
    if (!(key in prev)) return prev;
    const { [key]: _, ...rest } = prev;
    return rest;
  });
  clearCommentDraft("diff:" + key);
}

function lineNumForSide(
  line: DiffLineEntry,
  side: "old" | "new" | "ctx",
): number | null {
  if (side === "old") return line.old_line;
  if (side === "new") return line.new_line;
  return line.new_line ?? line.old_line;
}

function lineTextForSide(
  line: DisplayDiffLine,
  side: "old" | "new" | "ctx",
): string {
  if (side === "old" && line.oldText !== undefined) {
    return line.oldText;
  }
  return line.text;
}

function lineBelongsToSide(
  line: DiffLineEntry,
  side: "old" | "new" | "ctx",
): boolean {
  if (side === "old") return line.old_line != null;
  if (side === "new") return line.new_line != null;
  return line.kind === "context";
}

function draftMatchesLineBlock(
  draft: DiffSelectionDraft,
  filePath: string,
  blockLines: DiffLineEntry[],
): boolean {
  if (
    draft.startLine == null ||
    draft.endLine == null ||
    draft.lines.length === 0
  ) {
    return false;
  }
  const lo = Math.min(draft.startLine, draft.endLine);
  const hi = Math.max(draft.startLine, draft.endLine);
  const expectedCount = hi - lo + 1;
  if (draft.lines.length !== expectedCount) return false;

  const matched: Array<{ num: number; line: DiffLineEntry }> = [];
  for (const l of blockLines) {
    if (!lineBelongsToSide(l, draft.side)) continue;
    const num = lineNumForSide(l, draft.side);
    if (num == null || num < lo || num > hi) continue;
    matched.push({ num, line: l });
  }
  if (matched.length !== expectedCount) return false;
  for (let i = 0; i < expectedCount; i += 1) {
    const entry = matched[i]!;
    if (entry.num !== lo + i) return false;
    if (entry.line.text !== draft.lines[i]) return false;
  }
  const lastLine = matched[matched.length - 1]!.line;
  const keySide: "old" | "new" =
    lastLine.kind === "del"
      ? "old"
      : lastLine.new_line != null
        ? "new"
        : "old";
  const lineNum =
    lastLine.kind === "del"
      ? lastLine.old_line
      : (lastLine.new_line ?? lastLine.old_line);
  const lineKey = commentLineKey(filePath, keySide, lineNum);
  const altOldKey =
    lastLine.kind === "context" && lastLine.old_line != null
      ? commentLineKey(filePath, "old", lastLine.old_line)
      : null;
  return (
    draft.key === lineKey || (altOldKey !== null && draft.key === altOldKey)
  );
}

function draftMatchesDoc(
  draft: DiffSelectionDraft,
  sessionKey: string,
  ws: string | null,
  doc: VcsDiffDocument,
  extraBlocks?: DiffLineEntry[][],
): boolean {
  if (draft.sessionKey !== sessionKey) return false;
  if ((draft.workspace ?? null) !== (ws ?? null)) return false;
  if (draft.revLabel !== doc.spec_label) return false;
  const file = doc.files.find((f) => f.path === draft.filePath);
  if (!file) return false;
  for (const h of file.hunks) {
    if (draftMatchesLineBlock(draft, file.path, h.lines)) {
      return true;
    }
  }
  if (extraBlocks) {
    for (const block of extraBlocks) {
      if (draftMatchesLineBlock(draft, file.path, block)) {
        return true;
      }
    }
  }
  return false;
}

type DiffDragState = {
  filePath: string;
  blockId: string;
  revLabel: string;
  side: "old" | "new" | "ctx";
  hunkLines: DisplayDiffLine[];
  anchorIdx: number;
  currentIdx: number;
  moved: boolean;
  splitCol?: "left" | "right";
};

type SplitRow = {
  left: DisplayDiffLine | null;
  leftIdx: number;
  right: DisplayDiffLine | null;
  rightIdx: number;
};

type ExpandedGapState = {
  lines: DiffLineEntry[];
  loading: boolean;
  error: string | null;
  hasMore?: boolean;
  totalLines?: number | null;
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

const MAX_REVIEW_STATE_ENTRIES = 100;
const diffReviewStateCache = new Map<
  string,
  DiffReviewStateSnapshot<DiffLineEntry>
>();

function restoreExpandedGaps(
  persisted: Record<string, PersistedDiffExpandedGap<DiffLineEntry>>,
): Record<string, ExpandedGapState> {
  const out: Record<string, ExpandedGapState> = Object.create(null);
  for (const [gapKey, entry] of Object.entries(persisted)) {
    out[gapKey] = {
      lines: entry.lines,
      loading: false,
      error: null,
      hasMore: entry.hasMore,
      totalLines: entry.totalLines,
    };
  }
  return out;
}

function storeDiffReviewSnapshot(
  key: string,
  snapshot: DiffReviewStateSnapshot<DiffLineEntry>,
) {
  if (diffReviewStateCache.has(key)) {
    diffReviewStateCache.delete(key);
  }
  diffReviewStateCache.set(key, snapshot);
  while (diffReviewStateCache.size > MAX_REVIEW_STATE_ENTRIES) {
    const oldest = diffReviewStateCache.keys().next().value;
    if (oldest === undefined) break;
    diffReviewStateCache.delete(oldest);
  }
}

const DIFF_MODE_STORAGE_KEY = "pt.diff.mode";
const DIFF_WRAP_STORAGE_KEY = "pt.diff.wrap";
const DIFF_WS_STORAGE_KEY = "pt.diff.whitespace";
const DIFF_IGNORE_WS_STORAGE_KEY = "pt.diff.ignoreWhitespace";
const DIFF_WORD_STORAGE_KEY = "pt.diff.wordDiff";
const DIFF_SIDEBAR_OPEN_KEY = "pt.diff.sidebarOpen";
const DIFF_SIDEBAR_WIDTH_KEY = "pt.diff.sidebarWidth";

const EXPAND_STEP = 20;
const MAX_EXPAND_ALL_GAP = 200;
const INITIAL_VISIBLE_FILES = 50;
const VISIBLE_FILES_STEP = 50;
const NARROW_VIEWPORT_PX = 860;
const NARROW_CONTAINER_PX = 600;
const AUTO_SPLIT_MIN_PX = 800;
const SIDEBAR_MIN_WIDTH = 160;
const SIDEBAR_MAX_WIDTH = 420;
const SIDEBAR_DEFAULT_WIDTH = 224;
const VIRTUALIZE_ROW_THRESHOLD = 200;
const VIRTUALIZE_OVERSCAN = 36;
const ESTIMATED_ROW_HEIGHT_PX = 22;

function readStoredDiffMode(): DiffViewMode {
  try {
    const val = window.localStorage.getItem(DIFF_MODE_STORAGE_KEY);
    if (val === "unified" || val === "split" || val === "auto") return val;
    return "auto";
  } catch {
    return "auto";
  }
}

function writeStoredDiffMode(mode: DiffViewMode): void {
  try {
    window.localStorage.setItem(DIFF_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const val = window.localStorage.getItem(key);
    if (val === "true") return true;
    if (val === "false") return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function writeStoredBool(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? "true" : "false");
  } catch {
    // Ignore storage errors.
  }
}

function readStoredSidebarWidth(): number {
  try {
    const raw = Number(window.localStorage.getItem(DIFF_SIDEBAR_WIDTH_KEY));
    if (Number.isFinite(raw) && raw >= SIDEBAR_MIN_WIDTH && raw <= SIDEBAR_MAX_WIDTH) {
      return raw;
    }
    return SIDEBAR_DEFAULT_WIDTH;
  } catch {
    return SIDEBAR_DEFAULT_WIDTH;
  }
}

function writeStoredSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(DIFF_SIDEBAR_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // Ignore storage errors.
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

function normalizeWhitespaceForIgnore(text: string): string {
  return text.trim().replace(/[ \t\r]+/g, " ");
}

function transformHunkForIgnoreWhitespace(
  hunk: DiffHunkEntry,
  origHunkIndex: number,
): {
  hunk: DisplayDiffHunk;
  hasNonWhitespaceChanges: boolean;
  additions: number;
  deletions: number;
} {
  const out: DisplayDiffLine[] = [];
  const src = hunk.lines;
  let i = 0;
  let additions = 0;
  let deletions = 0;

  while (i < src.length) {
    const line = src[i]!;
    if (line.kind === "context") {
      out.push(line);
      i += 1;
      continue;
    }
    const dels: DiffLineEntry[] = [];
    const adds: DiffLineEntry[] = [];
    while (i < src.length && src[i]!.kind === "del") {
      dels.push(src[i]!);
      i += 1;
    }
    while (i < src.length && src[i]!.kind === "add") {
      adds.push(src[i]!);
      i += 1;
    }

    const delNorms = dels.map((d) => normalizeWhitespaceForIgnore(d.text));
    const addNorms = adds.map((a) => normalizeWhitespaceForIgnore(a.text));
    const matchedAddForDel = new Array<number>(dels.length).fill(-1);
    const matchedDelForAdd = new Array<number>(adds.length).fill(-1);

    let nextAddCursor = 0;
    for (let di = 0; di < dels.length; di += 1) {
      const norm = delNorms[di]!;
      for (let ai = nextAddCursor; ai < adds.length; ai += 1) {
        if (matchedDelForAdd[ai] === -1 && addNorms[ai] === norm) {
          matchedAddForDel[di] = ai;
          matchedDelForAdd[ai] = di;
          nextAddCursor = ai + 1;
          break;
        }
      }
    }

    let di = 0;
    let ai = 0;
    while (di < dels.length || ai < adds.length) {
      if (di < dels.length && matchedAddForDel[di] === -1) {
        const d = dels[di]!;
        if (delNorms[di] === "") {
          out.push({
            kind: "context",
            old_line: d.old_line,
            new_line: null,
            text: d.text,
            wsCollapsed: "old",
          });
        } else {
          out.push(d);
          deletions += 1;
        }
        di += 1;
        continue;
      }
      if (ai < adds.length && matchedDelForAdd[ai] === -1) {
        const a = adds[ai]!;
        if (addNorms[ai] === "") {
          out.push({
            kind: "context",
            old_line: null,
            new_line: a.new_line,
            text: a.text,
            wsCollapsed: "new",
          });
        } else {
          out.push(a);
          additions += 1;
        }
        ai += 1;
        continue;
      }
      if (di < dels.length && ai < adds.length) {
        const d = dels[di]!;
        const a = adds[ai]!;
        out.push({
          kind: "context",
          old_line: d.old_line,
          new_line: a.new_line,
          text: a.text,
          oldText: d.text,
          wsCollapsed: a.new_line != null ? "new" : "old",
        });
        di += 1;
        ai += 1;
      }
    }
  }

  return {
    hunk: {
      header: hunk.header,
      lines: out,
      origHunkIndex,
    },
    hasNonWhitespaceChanges: additions > 0 || deletions > 0,
    additions,
    deletions,
  };
}

function buildSplitRows(lines: DisplayDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === "context") {
      const left =
        line.wsCollapsed === "new" && line.old_line == null ? null : line;
      const right =
        line.wsCollapsed === "old" && line.new_line == null ? null : line;
      rows.push({
        left,
        leftIdx: left ? i : -1,
        right,
        rightIdx: right ? i : -1,
      });
      i += 1;
      continue;
    }
    const dels: Array<{ line: DiffLineEntry; idx: number }> = [];
    const adds: Array<{ line: DiffLineEntry; idx: number }> = [];
    while (i < lines.length && lines[i]!.kind === "del") {
      dels.push({ line: lines[i]!, idx: i });
      i += 1;
    }
    while (i < lines.length && lines[i]!.kind === "add") {
      adds.push({ line: lines[i]!, idx: i });
      i += 1;
    }
    const count = Math.max(dels.length, adds.length);
    for (let j = 0; j < count; j += 1) {
      rows.push({
        left: dels[j]?.line ?? null,
        leftIdx: dels[j]?.idx ?? -1,
        right: adds[j]?.line ?? null,
        rightIdx: adds[j]?.idx ?? -1,
      });
    }
  }
  return rows;
}

function computeLineWordDiffs(
  lines: DiffLineEntry[],
): Map<number, WordDiffSpan[]> {
  const map = new Map<number, WordDiffSpan[]>();
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.kind === "context") {
      i += 1;
      continue;
    }
    const dels: number[] = [];
    const adds: number[] = [];
    while (i < lines.length && lines[i]!.kind === "del") {
      dels.push(i);
      i += 1;
    }
    while (i < lines.length && lines[i]!.kind === "add") {
      adds.push(i);
      i += 1;
    }
    const pairs = Math.min(dels.length, adds.length);
    for (let j = 0; j < pairs; j += 1) {
      const delIdx = dels[j]!;
      const addIdx = adds[j]!;
      const result = computeWordDiff(lines[delIdx]!.text, lines[addIdx]!.text);
      if (result) {
        map.set(delIdx, result.oldSpans);
        map.set(addIdx, result.newSpans);
      }
    }
  }
  return map;
}

function buildDiffFileTree(files: DiffFileEntry[]): DiffTreeNode[] {
  interface MutableDir {
    name: string;
    path: string;
    dirs: Map<string, MutableDir>;
    files: Array<{ name: string; file: DiffFileEntry }>;
  }

  const root: MutableDir = {
    name: "",
    path: "",
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const parts = file.path.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i]!;
      let child = cur.dirs.get(seg);
      if (!child) {
        child = {
          name: seg,
          path: cur.path ? `${cur.path}/${seg}` : seg,
          dirs: new Map(),
          files: [],
        };
        cur.dirs.set(seg, child);
      }
      cur = child;
    }
    cur.files.push({ name: parts[parts.length - 1]!, file });
  }

  function convert(dir: MutableDir): { nodes: DiffTreeNode[]; count: number } {
    const out: DiffTreeNode[] = [];
    let count = 0;

    const sortedDirs = [...dir.dirs.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (let sub of sortedDirs) {
      // Compact single-child directory chains (e.g. src/components/diff).
      let label = sub.name;
      while (sub.files.length === 0 && sub.dirs.size === 1) {
        const only = [...sub.dirs.values()][0]!;
        label = `${label}/${only.name}`;
        sub = only;
      }
      const childRes = convert(sub);
      count += childRes.count;
      out.push({
        kind: "dir",
        id: sub.path,
        name: label,
        children: childRes.nodes,
        fileCount: childRes.count,
      });
    }

    const sortedFiles = [...dir.files].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const f of sortedFiles) {
      count += 1;
      out.push({
        kind: "file",
        id: f.file.path,
        name: f.name,
        file: f.file,
      });
    }

    return { nodes: out, count };
  }

  return convert(root).nodes;
}

type HunkRef = {
  id: string;
  filePath: string;
  fileIndex: number;
  hunkIndex: number;
  hunkKey: string;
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
  return displayDiffFilePath(file);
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

function renderSpanTextWithWhitespace(text: string, showWhitespace: boolean) {
  if (!showWhitespace || (!text.includes(" ") && !text.includes("\t"))) {
    return text;
  }
  const parts: Array<{ text: string; ws: boolean }> = [];
  let buf = "";
  const flush = () => {
    if (buf) {
      parts.push({ text: buf, ws: false });
      buf = "";
    }
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === " ") {
      flush();
      parts.push({ text: "·", ws: true });
    } else if (ch === "\t") {
      flush();
      parts.push({ text: "→   ", ws: true });
    } else {
      buf += ch;
    }
  }
  flush();
  return (
    <For each={parts}>
      {(part) =>
        part.ws ? <span class="diff-ws">{part.text}</span> : part.text
      }
    </For>
  );
}

function renderHighlightedLine(
  spans: RenderedSpan[],
  fallbackText: string,
  showWhitespace: boolean,
  lineMatches?: DiffFindMatch[],
  currentMatchIdx = -1,
  allowCurrentMark = true,
) {
  if (!lineMatches || lineMatches.length === 0) {
    if (spans.length === 0) {
      return renderSpanTextWithWhitespace(fallbackText, showWhitespace);
    }
    return (
      <For each={spans}>
        {(sp) => {
          const cls = sp.diff
            ? sp.cls
              ? `${sp.cls} diff-word-${sp.diff}`
              : `diff-word-${sp.diff}`
            : sp.cls;
          if (!cls) {
            return renderSpanTextWithWhitespace(sp.text, showWhitespace);
          }
          return (
            <span class={cls}>
              {renderSpanTextWithWhitespace(sp.text, showWhitespace)}
            </span>
          );
        }}
      </For>
    );
  }

  const baseSpans: RenderedSpan[] =
    spans.length > 0 ? spans : [{ text: fallbackText, cls: "" }];
  const pieces: Array<{
    text: string;
    cls: string;
    hit: "none" | "match" | "current";
  }> = [];

  let offset = 0;
  for (const sp of baseSpans) {
    const segStart = offset;
    const segEnd = offset + sp.text.length;
    offset = segEnd;
    const cls = sp.diff
      ? sp.cls
        ? `${sp.cls} diff-word-${sp.diff}`
        : `diff-word-${sp.diff}`
      : sp.cls;
    let cursor = segStart;
    for (const m of lineMatches) {
      if (m.end <= cursor) continue;
      if (m.start >= segEnd) break;
      const hiStart = Math.max(cursor, m.start);
      const hiEnd = Math.min(segEnd, m.end);
      if (hiStart > cursor) {
        pieces.push({
          text: sp.text.slice(cursor - segStart, hiStart - segStart),
          cls,
          hit: "none",
        });
      }
      if (hiEnd > hiStart) {
        pieces.push({
          text: sp.text.slice(hiStart - segStart, hiEnd - segStart),
          cls,
          hit:
            allowCurrentMark && m.index === currentMatchIdx
              ? "current"
              : "match",
        });
      }
      cursor = hiEnd;
    }
    if (cursor < segEnd) {
      pieces.push({
        text: sp.text.slice(cursor - segStart),
        cls,
        hit: "none",
      });
    }
  }

  return (
    <For each={pieces}>
      {(piece) => {
        const inner = renderSpanTextWithWhitespace(piece.text, showWhitespace);
        const withCls = piece.cls ? <span class={piece.cls}>{inner}</span> : inner;
        if (piece.hit === "none") return withCls;
        return (
          <mark
            class={
              piece.hit === "current"
                ? "diff-find-hit diff-find-hit-current"
                : "diff-find-hit"
            }
            data-diff-find-hit
            data-diff-find-current={
              piece.hit === "current" ? "true" : undefined
            }
          >
            {withCls}
          </mark>
        );
      }}
    </For>
  );
}

export function DiffViewer(p: DocumentProps) {
  let rootEl: HTMLDivElement | undefined;
  let scroller: HTMLDivElement | undefined;
  let fileListEl: HTMLElement | undefined;
  let treeFilterInputEl: HTMLInputElement | undefined;
  let revInputEl: HTMLInputElement | undefined;
  let fromInputEl: HTMLInputElement | undefined;
  let commentFormEl: HTMLFormElement | undefined;
  let commitTabsEl: HTMLDivElement | undefined;
  let optionsWrapEl: HTMLDivElement | undefined;
  let optionsBtnEl: HTMLButtonElement | undefined;
  let optionsMenuEl: HTMLDivElement | undefined;
  const [optionsMenuPos, setOptionsMenuPos] = createSignal<{
    top: number;
    left: number;
    maxHeight: number;
  }>({ top: 8, left: 8, maxHeight: 420 });
  let findInputEl: HTMLInputElement | undefined;
  let commentScrollRaf = 0;
  let scrollRaf = 0;

  const [preset, setPreset] = createSignal<DiffPresetId>("working_copy");
  const [revision, edit] = createSignal("@");
  const [fromRev, setFromRev] = createSignal("@-");
  const [toRev, setToRev] = createSignal("@");
  const [spec, setSpec] = createSignal<VcsDiffSpec>({ kind: "working_copy" });
  function apply(nextSpec: VcsDiffSpec) {
    batch(() => {
      setSpec(nextSpec);
      if (shouldClearTurnFilterForSpec(nextSpec)) {
        clearFilter();
      }
    });
  }
  const [workspace, setWorkspace] = createSignal<string>("");
  const [workspaces, setWorkspaces] = createSignal<string[]>([]);
  const [workspacesLoaded, setWorkspacesLoaded] = createSignal<boolean>(false);
  const [workspaceDiscoveryError, setWorkspaceDiscoveryError] = createSignal<
    string | null
  >(null);
  const [filterPaths, setFilterPaths] = createSignal<string[]>([]);
  const [filterBanner, setFilterBanner] = createSignal<string>("");
  const [refreshSeq, setRefreshSeq] = createSignal<number>(0);

  // Z4: Per-turn agent edits filter state backed by persisted SessionEvidence.
  // Operator note: The operator is skeptical of per-turn diff filtering (prefers
  // agents ending turns with clickable commit-range IDs for real workflows, and
  // only finds per-turn diff useful for quick ad-hoc sessions). Keep the selector
  // hidden unless tool-edit evidence exists and never attribute dirty working-copy
  // edits to an agent turn.
  const evidence = useSessionEvidence(p.client, p.view.session_key);
  const turnSummary = evidence.summary;
  const [turnScope, setTurnScope] = createSignal<TurnDiffScope>("all");
  const [turnPreviewsOpen, setTurnPreviewsOpen] = createSignal<boolean | null>(
    null,
  );

  // Commit tabs state: remembers the range's commits when drilling into a single commit tab.
  const [rangeCommits, setRangeCommits] = createSignal<VcsCommitSummary[]>([]);
  const [rangeBaseSpec, setRangeBaseSpec] = createSignal<VcsDiffSpec | null>(
    null,
  );
  const [selectedCommitId, setSelectedCommitId] = createSignal<string | null>(
    null,
  );

  // Unified review selection (single-line or drag-selected multi-line) & Review Tray
  const [selectionDraft, setSelectionDraft] =
    createSignal<DiffSelectionDraft | null>(null);
  const [draftFocusToken, setDraftFocusToken] = createSignal(0);
  let nextDraftFocusToken = 0;
  const [dragState, setDragState] = createSignal<DiffDragState | null>(null);
  const [reviewTrayOpen, setReviewTrayOpen] = createSignal(true);
  const [editingTrayUid, setEditingTrayUid] = createSignal<string | null>(null);
  const [editingTrayNote, setEditingTrayNote] = createSignal("");
  const [trayEditFocusToken, setTrayEditFocusToken] = createSignal(0);
  let nextTrayEditFocusToken = 0;
  const [editingInlineUid, setEditingInlineUid] = createSignal<string | null>(
    null,
  );
  const [editingInlineNote, setEditingInlineNote] = createSignal("");
  const [inlineEditFocusToken, setInlineEditFocusToken] = createSignal(0);
  let nextInlineEditFocusToken = 0;
  const [copiedFilePath, setCopiedFilePath] = createSignal<string | null>(null);
  const [jumpNotice, setJumpNotice] = createSignal<string | null>(null);
  const [pendingJumpRef, setPendingJumpRef] = createSignal<{
    uid: string;
    workspace: string | null;
    sessionKey: string;
  } | null>(null);
  let copyFileTimer: number | undefined;
  let jumpNoticeTimer: number | undefined;
  let lastPointerFinalizeMs = 0;

  const sessionRefs = createMemo(() =>
    getSessionReferences(p.view.session_key),
  );
  const diffRefs = createMemo(() =>
    sessionRefs().filter((r) => r.source === "diff"),
  );
  const commentCountsByFile = createMemo(() => {
    const map = new Map<string, number>();
    for (const r of diffRefs()) {
      const fp = r.diff?.filePath;
      if (fp) map.set(fp, (map.get(fp) ?? 0) + 1);
    }
    return map;
  });

  // Collapse, viewed, navigation, and expansion state
  const [collapsedFiles, setCollapsedFiles] = createSignal<Set<string>>(
    new Set(),
  );
  const [viewedFiles, setViewedFiles] = createSignal<Map<string, string>>(
    new Map(),
  );
  const [collapsedDirs, setCollapsedDirs] = createSignal<Set<string>>(
    new Set(),
  );
  const [filterCollapsedDirs, setFilterCollapsedDirs] = createSignal<
    Set<string>
  >(new Set());
  const [focusedTreeKey, setFocusedTreeKey] = createSignal<string | null>(null);
  const [activeHunk, setActiveHunk] =
    createSignal<ActiveDiffHunkTarget | null>(null);
  const [activeFilePath, setActiveFilePath] = createSignal<string | null>(null);
  let activeReviewStateKey: string | null = null;
  let activeReviewFingerprints = new Map<string, string>();
  let activeReviewKnownPaths: string[] = [];
  let activeReviewSnapshotIdentity: string | null = null;
  let restoringReviewState = false;

  // Layout & rendering toggles
  const [preferredMode, setPreferredMode] = createSignal<DiffViewMode>(
    readStoredDiffMode(),
  );
  const [wrapLines, setWrapLines] = createSignal<boolean>(
    readStoredBool(DIFF_WRAP_STORAGE_KEY, false),
  );
  const [showWhitespace, setShowWhitespace] = createSignal<boolean>(
    readStoredBool(DIFF_WS_STORAGE_KEY, false),
  );
  const [ignoreWhitespace, setIgnoreWhitespace] = createSignal<boolean>(
    readStoredBool(DIFF_IGNORE_WS_STORAGE_KEY, false),
  );
  const [showWordDiffs, setShowWordDiffs] = createSignal<boolean>(
    readStoredBool(DIFF_WORD_STORAGE_KEY, true),
  );
  const [optionsOpen, setOptionsOpen] = createSignal<boolean>(false);

  // Pane-scoped content find state
  const [findOpen, setFindOpen] = createSignal<boolean>(false);
  const [findQuery, setFindQuery] = createSignal<string>("");
  const [findCaseSensitive, setFindCaseSensitive] = createSignal<boolean>(false);
  const [findIdx, setFindIdx] = createSignal<number>(-1);

  // Sidebar state
  const [sidebarOpen, setSidebarOpen] = createSignal<boolean>(
    readStoredBool(DIFF_SIDEBAR_OPEN_KEY, true),
  );
  const [sidebarWidth, setSidebarWidth] = createSignal<number>(
    readStoredSidebarWidth(),
  );
  const [treeFilter, setTreeFilter] = createSignal<string>("");
  const [resizingSidebar, setResizingSidebar] = createSignal<boolean>(false);

  // Viewport / container dimensions & scroll position (for virtualization)
  const [viewportWidth, setViewportWidth] = createSignal<number>(
    typeof window !== "undefined" ? window.innerWidth : 1280,
  );
  const [containerWidth, setContainerWidth] = createSignal<number>(0);
  const [viewerWidth, setViewerWidth] = createSignal<number>(0);
  const [scrollTop, setScrollTop] = createSignal<number>(0);
  const [scrollerHeight, setScrollerHeight] = createSignal<number>(600);

  // Language highlight cache version bump
  const [langVersion, setLangVersion] = createSignal<number>(0);

  // Context expansion & file pagination
  const [expandedGaps, setExpandedGaps] = createSignal<
    Record<string, ExpandedGapState>
  >({});
  const [visibleFileLimit, setVisibleFileLimit] = createSignal<number>(
    INITIAL_VISIBLE_FILES,
  );

  const fileEls = new Map<string, HTMLElement>();
  const hunkEls = new Map<string, HTMLElement>();
  const treeItemBtnEls = new Map<string, HTMLButtonElement>();
  const treeFileRowEls = new Map<string, HTMLElement>();

  const scrollKey = () => `${p.view.session_key}\0${p.pane.id}`;

  let workspaceRefreshGen = 0;

  async function refreshWorkspaces() {
    const sessionKey = p.view.session_key;
    const gen = ++workspaceRefreshGen;
    try {
      const next = await p.client.call({
        type: "list_vcs_workspaces",
        session_key: sessionKey,
      });
      if (gen !== workspaceRefreshGen || p.view.session_key !== sessionKey) {
        return;
      }
      const current = workspace();
      const disappeared = current !== "" && !next.includes(current);
      batch(() => {
        setWorkspaces(next);
        setWorkspacesLoaded(true);
        setWorkspaceDiscoveryError(null);
      });
      if (disappeared) {
        selectWorkspace("", { fromPendingJump: !!pendingJumpRef() });
      }
    } catch (err) {
      if (gen === workspaceRefreshGen && p.view.session_key === sessionKey) {
        setWorkspaceDiscoveryError(
          formatError(err, "Could not refresh workspaces."),
        );
      }
    }
  }

  let lastAppliedFilterKey = "";
  let lastWorkspacesSessionKey = "";

  createEffect(() => {
    const sessionKey = p.view.session_key;
    if (sessionKey !== lastWorkspacesSessionKey) {
      lastWorkspacesSessionKey = sessionKey;
      workspaceRefreshGen += 1;
      setWorkspaces([]);
      setWorkspacesLoaded(false);
      setWorkspaceDiscoveryError(null);
      setPendingJumpRef(null);
      setJumpNotice(null);
    }
    const req = diffFilterMap()[sessionKey];
    const reqKey = req ? `${sessionKey}:${req.seq}` : `${sessionKey}:none`;
    if (req && reqKey !== lastAppliedFilterKey) {
      lastAppliedFilterKey = reqKey;
      batch(() => {
        setPendingJumpRef(null);
        setTurnScope(req.turnScope ?? "all");
        setTurnPreviewsOpen(null);
        setFilterPaths(req.paths);
        setFilterBanner(req.banner);
        setPreset("working_copy");
        edit("@");
        setSelectedCommitId(null);
        setRangeCommits([]);
        setRangeBaseSpec(null);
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
        setTurnScope("all");
        setTurnPreviewsOpen(null);
        setFilterPaths([]);
        setFilterBanner("");
        setWorkspace("");
      });
      void refreshWorkspaces();
    }
  });

  function clearFilter() {
    batch(() => {
      setTurnScope("all");
      setTurnPreviewsOpen(null);
      if (untrack(filterPaths).length > 0) {
        setFilterPaths([]);
      }
      setFilterBanner("");
    });
    clearDiffFilterRequest(p.view.session_key);
  }

  const activeTurnResolution = createMemo(() =>
    resolveTurnScope(turnSummary(), turnScope()),
  );

  const turnScopeOptions = createMemo<SelectOption<TurnDiffScope>[]>(() => {
    const summary = turnSummary();
    if (summary.allFiles.length === 0) return [];
    const totalCount = summary.allFiles.length;
    const opts: SelectOption<TurnDiffScope>[] = [
      { value: "all", label: "All workspace changes" },
      {
        value: "agent_all",
        label: `All agent-edited files (${totalCount})`,
      },
      ...summary.turns.map((group, idx) => ({
        value: group.scopeId,
        label: turnScopeOptionLabel(group),
        separatorBefore: idx === 0,
      })),
    ];
    return opts;
  });

  createEffect(() => {
    const scope = turnScope();
    if (scope === "all" || evidence.status() !== "success") return;
    const resolved = activeTurnResolution();
    if (!resolved.valid) {
      // Selected turn disappeared (e.g. after rewind); reset cleanly.
      clearFilter();
      return;
    }
    const nextWorkspace = resolved.workspace ?? "";
    const curPaths = untrack(filterPaths);
    const samePaths =
      curPaths.length === resolved.paths.length &&
      curPaths.every((v, i) => v === resolved.paths[i]);
    const sameBanner = untrack(filterBanner) === resolved.banner;
    const sameWorkspace = untrack(workspace) === nextWorkspace;
    if (!samePaths || !sameBanner || !sameWorkspace) {
      batch(() => {
        if (!samePaths) setFilterPaths(resolved.paths);
        if (!sameBanner) setFilterBanner(resolved.banner);
        if (!sameWorkspace) {
          setWorkspace(nextWorkspace);
          setSelectedCommitId(null);
          setRangeCommits([]);
          setRangeBaseSpec(null);
        }
      });
      if (!sameWorkspace) {
        void refreshWorkspaces();
      }
    }
    syncDiffFilterRequest(p.view.session_key, {
      paths: resolved.paths,
      banner: resolved.banner,
      workspace: resolved.workspace ?? null,
      turnScope: scope,
    });
  });

  function selectTurnScope(next: TurnDiffScope) {
    if (next === "all") {
      clearFilter();
      return;
    }
    const resolved = resolveTurnScope(turnSummary(), next);
    if (!resolved.valid) {
      clearFilter();
      return;
    }
    setDiffFilterRequest(p.view.session_key, {
      paths: resolved.paths,
      banner: resolved.banner,
      workspace: resolved.workspace ?? null,
      turnScope: next,
    });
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
        return { ok: true, doc, workspace: reqWorkspace, spec: q.spec };
      } catch (err) {
        if (q.workspace) {
          void refreshWorkspaces();
        }
        return {
          ok: false,
          ...parseDiffFetchError(err),
          workspace: reqWorkspace,
          spec: q.spec,
        };
      }
    },
  );

  const loadedWorkspace = createMemo<string | null>(
    () => data()?.workspace ?? null,
  );

  const loadedSpec = createMemo<VcsDiffSpec | null>(() => data()?.spec ?? null);

  const inlineCommentsByLineKey = createMemo(() => {
    const map = new Map<string, ReferenceItem[]>();
    const ws = loadedWorkspace();
    const specVal = loadedSpec();
    const currentScope = specVal ? diffComparisonScopeKey(specVal) : null;
    for (const r of diffRefs()) {
      if (r.stale || !r.diff) continue;
      if ((r.diff.workspace ?? null) !== ws) continue;
      if (
        r.diff.comparisonScope &&
        currentScope &&
        r.diff.comparisonScope !== currentScope
      ) {
        continue;
      }
      const lineNum = r.diff.endLine ?? r.diff.startLine;
      if (lineNum == null) continue;
      const keySide: "old" | "new" = r.diff.side === "old" ? "old" : "new";
      const key = commentLineKey(r.diff.filePath, keySide, lineNum);
      const bucket = map.get(key);
      if (bucket) bucket.push(r);
      else map.set(key, [r]);
    }
    return map;
  });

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

  const diffHostId = () =>
    p.client.summary(p.view.session_key)?.host_id ?? "local";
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

  const isExternalWorkspace = () => {
    const ws = loadedWorkspace();
    return Boolean(ws && ws.startsWith("/"));
  };

  const diffEffectiveRoot = () => {
    const ws = loadedWorkspace();
    if (ws && ws.startsWith("/")) return ws.replace(/\/+$/, "");
    return diffProjectRoot().replace(/\/+$/, "");
  };

  const diffWorkspaceRelPath = () => {
    const ws = loadedWorkspace();
    if (!ws || ws.startsWith("/")) return "";
    return workspaceLabel(ws);
  };

  const diffTargetRelPath = () => {
    const wsRel = diffWorkspaceRelPath();
    const filtered = filterPaths()[0];
    if (!filtered) return wsRel;
    const extRoot = isExternalWorkspace() ? diffEffectiveRoot() : "";
    let rel = filtered.trim();
    if (extRoot && rel.startsWith(`${extRoot}/`)) {
      rel = rel.slice(extRoot.length + 1);
    }
    const clean = normalizeDiffPath(rel);
    if (!clean) return wsRel;
    if (!wsRel) return clean;
    if (clean === wsRel || clean.startsWith(`${wsRel}/`)) return clean;
    return `${wsRel}/${clean}`;
  };

  const diffCopyTarget = () => {
    const rel = diffTargetRelPath();
    const root = diffEffectiveRoot();
    if (!rel) return root || diffProjectRoot();
    if (filterPaths()[0] && !diffWorkspaceRelPath() && !isExternalWorkspace()) {
      return rel;
    }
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
    const root = diffEffectiveRoot();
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
      setExternalOpenError(formatError(err));
    }
  }

  async function openDiffInTerminal() {
    if (isStale()) return;
    const root = diffEffectiveRoot();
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
      setExternalOpenError(formatError(err));
    }
  }

  function openFileInTab(filePath: string) {
    if (isExternalWorkspace()) return;
    const wsRel = diffWorkspaceRelPath();
    const clean = normalizeDiffPath(filePath);
    const relPath =
      wsRel && !clean.startsWith(`${wsRel}/`) ? `${wsRel}/${clean}` : clean;
    if (p.api) {
      p.api().openFile(relPath, { pin: true });
    } else {
      window.dispatchEvent(
        new CustomEvent("pt-open-file", {
          detail: {
            session_key: p.view.session_key,
            rel_path: relPath,
            pin: true,
          },
        }),
      );
    }
  }

  usePaneScrollMemory(() => scroller, scrollKey, false);

  // Sync range commits whenever a fresh non-single-commit-tab diff loads.
  createEffect(() => {
    const doc = diffDoc();
    const currentSpec = spec();
    if (
      !shouldSyncRangeCommits({
        isStale: isStale(),
        hasDoc: Boolean(doc),
        selectedCommitId: selectedCommitId(),
        loadedSpec: loadedSpec(),
        currentSpec,
      })
    ) {
      return;
    }
    setRangeCommits(doc!.commits ?? []);
    setRangeBaseSpec(currentSpec);
  });

  // Restore or reconcile per-comparison review state when the loaded diff changes.
  createEffect(() => {
    const q = diffQuery();
    const res = data();
    const loading = data.loading;

    if (!loading) {
      if (res?.ok) {
        const nextKey = diffReviewStateKey(q.sessionKey, res.workspace, res.spec);
        const saved = diffReviewStateCache.get(nextKey);
        const reconciled = reconcileDiffReviewState(
          res.doc,
          saved,
          isAutoCollapsedFile,
          INITIAL_VISIBLE_FILES,
        );
        restoringReviewState = true;
        batch(() => {
          setCollapsedFiles(reconciled.collapsedFiles);
          setViewedFiles(reconciled.viewedFiles);
          setActiveHunk(reconciled.activeHunk);
          setActiveFilePath(reconciled.activeFilePath);
          setExpandedGaps(restoreExpandedGaps(reconciled.expandedGaps));
          setVisibleFileLimit(reconciled.visibleFileLimit);
          setDragState(null);
          setExternalOpenError("");
        });
        restoringReviewState = false;
        activeReviewStateKey = nextKey;
        activeReviewFingerprints = reconciled.fileFingerprints;
        activeReviewKnownPaths = reconciled.snapshot.knownFilePaths;
        activeReviewSnapshotIdentity = reconciled.snapshotIdentity;
        storeDiffReviewSnapshot(nextKey, reconciled.snapshot);
      } else if (res) {
        activeReviewStateKey = null;
        activeReviewFingerprints = new Map();
        activeReviewKnownPaths = [];
        activeReviewSnapshotIdentity = null;
        restoringReviewState = true;
        batch(() => {
          setCollapsedFiles(new Set<string>());
          setViewedFiles(new Map<string, string>());
          setActiveHunk(null);
          setActiveFilePath(null);
          setDragState(null);
          setExpandedGaps({});
          setVisibleFileLimit(INITIAL_VISIBLE_FILES);
          setExternalOpenError("");
        });
        restoringReviewState = false;
      }
    }

    const curDraft = untrack(selectionDraft);
    if (curDraft) {
      const reqWs = q.workspace ?? null;
      if (
        curDraft.sessionKey !== q.sessionKey ||
        (curDraft.workspace ?? null) !== reqWs
      ) {
        setSelectionDraft(null);
        setDraftFocusToken(0);
      } else if (!loading && res) {
        if (
          !res.ok ||
          !draftMatchesDoc(curDraft, q.sessionKey, res.workspace, res.doc)
        ) {
          setSelectionDraft(null);
          setDraftFocusToken(0);
        }
      }
    }
  });

  // Persist per-comparison review progress whenever the user updates it.
  createEffect(() => {
    const viewed = viewedFiles();
    const collapsed = collapsedFiles();
    const activePath = activeFilePath();
    const currentActiveHunk = activeHunk();
    const gaps = expandedGaps();
    const limit = visibleFileLimit();
    if (restoringReviewState) return;
    const key = activeReviewStateKey;
    if (!key) return;
    const res = untrack(data);
    const q = untrack(diffQuery);
    if (!res?.ok || untrack(() => data.loading)) return;
    const loadedKey = diffReviewStateKey(q.sessionKey, res.workspace, res.spec);
    if (loadedKey !== key) return;
    const viewedRecord: Record<string, string> = Object.create(null);
    for (const [k, v] of viewed) {
      viewedRecord[k] = v;
    }
    const fpRecord: Record<string, string> = Object.create(null);
    for (const [k, v] of activeReviewFingerprints) {
      fpRecord[k] = v;
    }
    storeDiffReviewSnapshot(key, {
      viewedFiles: viewedRecord,
      collapsedFiles: [...collapsed],
      knownFilePaths: activeReviewKnownPaths,
      fileFingerprints: fpRecord,
      snapshotIdentity: activeReviewSnapshotIdentity,
      activeFilePath: activePath,
      activeHunk: currentActiveHunk,
      expandedGaps: sanitizePersistedExpandedGaps(gaps),
      visibleFileLimit: limit,
    });
  });

  // Load CodeMirror / Lezer languages asynchronously for all files in the diff.
  createEffect(() => {
    const list = diffDoc()?.files ?? [];
    for (const f of list) {
      if (f.is_binary) continue;
      if (getCachedDiffLanguage(f.path)) continue;
      void loadDiffLanguage(f.path).then((lang) => {
        if (lang) setLangVersion((v) => v + 1);
      });
    }
  });

  const isNarrow = createMemo(
    () =>
      viewportWidth() < NARROW_VIEWPORT_PX ||
      (containerWidth() > 0 && containerWidth() < NARROW_CONTAINER_PX),
  );

  const isStackedSidebar = createMemo(
    () =>
      viewportWidth() < NARROW_VIEWPORT_PX ||
      (viewerWidth() > 0 && viewerWidth() < 640),
  );

  const effectiveMode = createMemo<EffectiveDiffMode>(() => {
    const pref = preferredMode();
    if (pref === "unified") return "unified";
    if (pref === "auto") {
      return containerWidth() >= AUTO_SPLIT_MIN_PX ? "split" : "unified";
    }
    return !isNarrow() ? "split" : "unified";
  });

  const narrowFallback = createMemo(
    () => preferredMode() === "split" && isNarrow(),
  );

  function selectMode(next: DiffViewMode) {
    setPreferredMode(next);
    writeStoredDiffMode(next);
  }

  function toggleWrap() {
    const next = !wrapLines();
    setWrapLines(next);
    writeStoredBool(DIFF_WRAP_STORAGE_KEY, next);
  }

  function toggleWhitespace() {
    const next = !showWhitespace();
    setShowWhitespace(next);
    writeStoredBool(DIFF_WS_STORAGE_KEY, next);
  }

  function toggleIgnoreWhitespace() {
    const next = !ignoreWhitespace();
    setIgnoreWhitespace(next);
    writeStoredBool(DIFF_IGNORE_WS_STORAGE_KEY, next);
  }

  function toggleWordDiffs() {
    const next = !showWordDiffs();
    setShowWordDiffs(next);
    writeStoredBool(DIFF_WORD_STORAGE_KEY, next);
  }

  function toggleSidebar() {
    const next = !sidebarOpen();
    setSidebarOpen(next);
    writeStoredBool(DIFF_SIDEBAR_OPEN_KEY, next);
  }

  function resetSidebarWidth() {
    setSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    writeStoredSidebarWidth(SIDEBAR_DEFAULT_WIDTH);
  }

  function onSidebarResizeKeyDown(ev: KeyboardEvent) {
    if (
      ev.key !== "ArrowLeft" &&
      ev.key !== "ArrowRight" &&
      ev.key !== "Home" &&
      ev.key !== "End"
    ) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    const cur = sidebarWidth();
    const step = ev.shiftKey ? 48 : 20;
    const next =
      ev.key === "Home"
        ? SIDEBAR_MIN_WIDTH
        : ev.key === "End"
          ? SIDEBAR_MAX_WIDTH
          : Math.max(
              SIDEBAR_MIN_WIDTH,
              Math.min(
                SIDEBAR_MAX_WIDTH,
                cur + (ev.key === "ArrowRight" ? step : -step),
              ),
            );
    setSidebarWidth(next);
    writeStoredSidebarWidth(next);
  }

  function startSidebarResize(ev: PointerEvent) {
    ev.preventDefault();
    const startX = ev.clientX;
    const startW = sidebarWidth();
    setResizingSidebar(true);
    const onMove = (moveEv: PointerEvent) => {
      const next = Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(SIDEBAR_MAX_WIDTH, startW + (moveEv.clientX - startX)),
      );
      setSidebarWidth(next);
    };
    const onUp = () => {
      setResizingSidebar(false);
      writeStoredSidebarWidth(sidebarWidth());
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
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
        oldBase: isDeleted
          ? startLine
          : startLine + (curBounds.oldStart - curBounds.newStart),
        newBase: isDeleted ? null : startLine,
        side,
        path,
      };
    }

    const prevBounds = file.hunks[hi - 1]
      ? parseHunkBounds(file.hunks[hi - 1]!)
      : null;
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
    const {
      resolved_from_commit,
      resolved_to_commit,
      operation_id,
      live_tree,
      live_side,
    } = loadedDoc;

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
        resolved_from_commit,
        resolved_to_commit,
        operation_id,
        live_tree,
        live_side,
        side: gap.side,
        path: gap.path,
        start_line: gap.startLine,
        end_line: gap.endLine,
        workspace: requestWorkspace,
      });
      if (
        diffDoc() !== loadedDoc ||
        spec() !== requestSpec ||
        (workspace() || undefined) !== requestWorkspace
      ) {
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
      if (
        diffDoc() !== loadedDoc ||
        spec() !== requestSpec ||
        (workspace() || undefined) !== requestWorkspace
      ) {
        return;
      }
      setExpandedGaps((prev) => ({
        ...prev,
        [gap.key]: {
          lines: prev[gap.key]?.lines ?? [],
          loading: false,
          error: formatError(err),
        },
      }));
    }
  }

  async function expandEofGap(file: DiffFileEntry) {
    if (isStale()) return;
    const loadedDoc = diffDoc();
    if (!loadedDoc || file.hunks.length === 0) return;
    const lastHunk = file.hunks[file.hunks.length - 1]!;
    const lastBounds = parseHunkBounds(lastHunk);
    if (!lastBounds) return;

    const key = `${file.path}:eof`;
    const current = expandedGaps()[key];
    if (current?.loading || current?.hasMore === false) return;

    const isDeleted = file.status === "deleted";
    const side: "old" | "new" = isDeleted ? "old" : "new";
    const path = isDeleted ? (file.old_path ?? file.path) : file.path;
    const expandedCount = current?.lines.length ?? 0;
    const anchorEnd = isDeleted ? lastBounds.oldEnd : lastBounds.newEnd;
    const startLine = anchorEnd + 1 + expandedCount;
    const endLine = startLine + EXPAND_STEP - 1;
    const oldBase = lastBounds.oldEnd + 1 + expandedCount;
    const newBase = isDeleted ? null : startLine;

    const requestSpec = spec();
    const requestWorkspace = loadedWorkspace() || undefined;
    const {
      resolved_from_commit,
      resolved_to_commit,
      operation_id,
      live_tree,
      live_side,
    } = loadedDoc;

    setExpandedGaps((prev) => ({
      ...prev,
      [key]: {
        lines: prev[key]?.lines ?? [],
        loading: true,
        error: null,
        hasMore: prev[key]?.hasMore,
        totalLines: prev[key]?.totalLines,
      },
    }));

    try {
      const res = await p.client.call({
        type: "get_vcs_file_lines",
        session_key: p.view.session_key,
        resolved_from_commit,
        resolved_to_commit,
        operation_id,
        live_tree,
        live_side,
        side,
        path,
        start_line: startLine,
        end_line: endLine,
        workspace: requestWorkspace,
      });
      if (
        diffDoc() !== loadedDoc ||
        spec() !== requestSpec ||
        (workspace() || undefined) !== requestWorkspace
      ) {
        return;
      }
      const fetched: DiffLineEntry[] = res.lines.map((text, idx) => ({
        kind: "context",
        old_line: oldBase + idx > 0 ? oldBase + idx : null,
        new_line: newBase != null ? newBase + idx : null,
        text,
      }));
      setExpandedGaps((prev) => {
        const existing = prev[key]?.lines ?? [];
        return {
          ...prev,
          [key]: {
            lines: [...existing, ...fetched],
            loading: false,
            error: null,
            hasMore: res.has_more,
            totalLines: res.total_lines,
          },
        };
      });
    } catch (err) {
      if (
        diffDoc() !== loadedDoc ||
        spec() !== requestSpec ||
        (workspace() || undefined) !== requestWorkspace
      ) {
        return;
      }
      setExpandedGaps((prev) => ({
        ...prev,
        [key]: {
          lines: prev[key]?.lines ?? [],
          loading: false,
          error: formatError(err),
          hasMore: prev[key]?.hasMore,
          totalLines: prev[key]?.totalLines,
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

  const sidebarFilteredFiles = createMemo(() => {
    const q = treeFilter().trim().toLowerCase();
    const list = files();
    if (!q) return list;
    return list.filter(
      (f) =>
        f.path.toLowerCase().includes(q) ||
        (f.old_path?.toLowerCase().includes(q) ?? false),
    );
  });

  const isTreeFiltering = createMemo(() => treeFilter().trim().length > 0);
  const effectiveCollapsedDirs = createMemo(() =>
    isTreeFiltering() ? filterCollapsedDirs() : collapsedDirs(),
  );

  function updateTreeFilter(next: string) {
    batch(() => {
      setTreeFilter(next);
      setFilterCollapsedDirs(new Set<string>());
    });
  }

  const fileTree = createMemo(() => buildDiffFileTree(sidebarFilteredFiles()));
  const visibleTreeRows = createMemo(() =>
    flattenVisibleDiffTree(fileTree(), effectiveCollapsedDirs()),
  );
  const rovingTreeKey = createMemo(() => {
    const rows = visibleTreeRows();
    if (rows.length === 0) return null;
    const cur = focusedTreeKey();
    if (cur && rows.some((r) => r.key === cur)) return cur;
    const active = activeFilePath();
    if (active && rows.some((r) => r.key === `file:${active}`)) {
      return `file:${active}`;
    }
    return rows[0]!.key;
  });

  const visibleFiles = createMemo(() => files().slice(0, visibleFileLimit()));
  const remainingFileCount = createMemo(() =>
    Math.max(0, files().length - visibleFiles().length),
  );

  const viewedCount = createMemo(() => {
    const set = viewedFiles();
    let count = 0;
    for (const f of files()) {
      if (set.has(f.path)) count += 1;
    }
    return count;
  });

  const displayFileMap = createMemo(() => {
    const ignoreWs = ignoreWhitespace();
    const map = new Map<
      string,
      {
        hunks: DisplayDiffHunk[];
        hiddenWhitespaceHunkCount: number;
        additions: number;
        deletions: number;
      }
    >();
    for (const f of files()) {
      if (!ignoreWs) {
        const counts = fileCounts(f);
        map.set(f.path, {
          hunks: f.hunks.map((h, idx) => ({
            header: h.header,
            lines: h.lines,
            origHunkIndex: idx,
          })),
          hiddenWhitespaceHunkCount: 0,
          additions: counts.additions,
          deletions: counts.deletions,
        });
      } else {
        const visible: DisplayDiffHunk[] = [];
        let hiddenWhitespaceHunkCount = 0;
        let additions = 0;
        let deletions = 0;
        for (let hi = 0; hi < f.hunks.length; hi += 1) {
          const transformed = transformHunkForIgnoreWhitespace(f.hunks[hi]!, hi);
          if (transformed.hasNonWhitespaceChanges) {
            visible.push(transformed.hunk);
            additions += transformed.additions;
            deletions += transformed.deletions;
          } else {
            hiddenWhitespaceHunkCount += 1;
          }
        }
        map.set(f.path, {
          hunks: visible,
          hiddenWhitespaceHunkCount,
          additions,
          deletions,
        });
      }
    }
    return map;
  });

  function displayCountsForFile(file: DiffFileEntry): {
    additions: number;
    deletions: number;
  } {
    const info = displayFileMap().get(file.path);
    if (info) return { additions: info.additions, deletions: info.deletions };
    return fileCounts(file);
  }

  const totals = createMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const f of files()) {
      const counts = displayCountsForFile(f);
      additions += counts.additions;
      deletions += counts.deletions;
    }
    return { additions, deletions };
  });

  const hunks = createMemo<HunkRef[]>(() => {
    const out: HunkRef[] = [];
    const list = files();
    const map = displayFileMap();
    for (let fi = 0; fi < list.length; fi += 1) {
      const file = list[fi]!;
      const displayHunks = map.get(file.path)?.hunks ?? [];
      for (let hi = 0; hi < displayHunks.length; hi += 1) {
        const h = displayHunks[hi]!;
        const rawHunk = file.hunks[h.origHunkIndex];
        out.push({
          id: `${fi}:${h.origHunkIndex}`,
          filePath: file.path,
          fileIndex: fi,
          hunkIndex: h.origHunkIndex,
          hunkKey: rawHunk ? computeDiffHunkKey(rawHunk) : h.header,
          header: h.header,
        });
      }
    }
    return out;
  });

  const findMatches = createMemo<DiffFindMatch[]>(() => {
    if (!findOpen()) return [];
    const rawQ = findQuery().trim();
    if (!rawQ) return [];
    const caseSensitive = findCaseSensitive();
    const escaped = rawQ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(escaped, caseSensitive ? "g" : "gi");

    const out: DiffFindMatch[] = [];
    const list = files();
    const map = displayFileMap();
    const gaps = expandedGaps();
    const isSplit = effectiveMode() === "split";

    const pushMatches = (
      fileIndex: number,
      filePath: string,
      hunkIndex: number,
      blockId: string,
      lineIdx: number,
      rawText: string,
      side?: "old" | "new",
    ) => {
      re.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = re.exec(rawText)) !== null) {
        const hitLen = m[0].length;
        if (hitLen === 0) {
          re.lastIndex += 1;
          continue;
        }
        out.push({
          index: out.length,
          fileIndex,
          filePath,
          hunkIndex,
          blockId,
          lineIdx,
          start: m.index,
          end: m.index + hitLen,
          side,
        });
      }
    };

    const scanBlock = (
      fileIndex: number,
      filePath: string,
      hunkIndex: number,
      blockId: string,
      blockLines: DisplayDiffLine[],
    ) => {
      for (let li = 0; li < blockLines.length; li += 1) {
        const line = blockLines[li]!;
        if (isSplit && line.oldText !== undefined && line.oldText !== line.text) {
          pushMatches(fileIndex, filePath, hunkIndex, blockId, li, line.oldText, "old");
          pushMatches(fileIndex, filePath, hunkIndex, blockId, li, line.text, "new");
        } else {
          pushMatches(fileIndex, filePath, hunkIndex, blockId, li, line.text);
        }
      }
    };

    for (let fi = 0; fi < list.length; fi += 1) {
      const file = list[fi]!;
      if (file.is_binary) continue;
      const displayHunks = map.get(file.path)?.hunks ?? [];
      for (const h of displayHunks) {
        const origHi = h.origHunkIndex;
        const gapKey = `${file.path}:${origHi}`;
        const gapLines = gaps[gapKey]?.lines;
        if (gapLines && gapLines.length > 0) {
          scanBlock(fi, file.path, origHi, `gap:${file.path}:${origHi}`, gapLines);
        }
        scanBlock(fi, file.path, origHi, `hunk:${file.path}:${origHi}`, h.lines);
      }
      const eofLines = gaps[`${file.path}:eof`]?.lines;
      if (eofLines && eofLines.length > 0) {
        scanBlock(fi, file.path, -1, `eof:${file.path}`, eofLines);
      }
    }
    return out;
  });

  const findMatchesByBlockLine = createMemo(() => {
    const map = new Map<string, DiffFindMatch[]>();
    for (const m of findMatches()) {
      const key = `${m.blockId}\0${m.lineIdx}`;
      let arr = map.get(key);
      if (!arr) {
        arr = [];
        map.set(key, arr);
      }
      arr.push(m);
    }
    return map;
  });

  const findTotal = createMemo(() => findMatches().length);

  function revealFindMatch(matchIndex: number) {
    const list = findMatches();
    if (matchIndex < 0 || matchIndex >= list.length) return;
    const match = list[matchIndex]!;
    setFindIdx(matchIndex);
    setActiveFilePath(match.filePath);

    const neededExpand = match.fileIndex >= visibleFileLimit();
    if (neededExpand) {
      setVisibleFileLimit(match.fileIndex + 1);
    }
    const wasCollapsed = isFileCollapsed(match.filePath);
    if (wasCollapsed) {
      setFileCollapsed(match.filePath, false);
    }

    const scrollCurrentIntoView = () => {
      const directMark = rootEl?.querySelector<HTMLElement>(
        '[data-diff-find-current="true"]',
      );
      if (directMark) {
        scrollTargetIntoView(directMark, "hunk");
        scrollMarkHorizontallyIntoView(directMark);
        return;
      }
      if (!scroller) return;
      const blockEl = rootEl?.querySelector<HTMLElement>(
        `[data-diff-block-id="${CSS.escape(match.blockId)}"]`,
      );
      if (!blockEl) {
        const fileEl = fileEls.get(match.filePath);
        if (fileEl) scrollTargetIntoView(fileEl, "file");
        return;
      }
      let targetRowIdx = match.lineIdx;
      if (effectiveMode() === "split") {
        const file = files()[match.fileIndex];
        let blockLines: DisplayDiffLine[] | undefined;
        if (match.blockId.startsWith("hunk:") && file) {
          blockLines = displayFileMap()
            .get(file.path)
            ?.hunks.find((h) => h.origHunkIndex === match.hunkIndex)?.lines;
        } else if (match.blockId.startsWith("gap:")) {
          blockLines = expandedGaps()[`${match.filePath}:${match.hunkIndex}`]?.lines;
        } else if (match.blockId.startsWith("eof:")) {
          blockLines = expandedGaps()[`${match.filePath}:eof`]?.lines;
        }
        if (blockLines) {
          const rows = buildSplitRows(blockLines);
          const foundRow = rows.findIndex((r) =>
            match.side === "old"
              ? r.leftIdx === match.lineIdx
              : match.side === "new"
                ? r.rightIdx === match.lineIdx
                : r.leftIdx === match.lineIdx || r.rightIdx === match.lineIdx,
          );
          if (foundRow >= 0) targetRowIdx = foundRow;
        }
      }
      clearPaneScrollLock(scrollKey());
      const scrollerRect = scroller.getBoundingClientRect();
      const blockRect = blockEl.getBoundingClientRect();
      const blockTopInScroller =
        scroller.scrollTop + (blockRect.top - scrollerRect.top);
      const targetScrollTop = Math.max(
        0,
        blockTopInScroller +
          targetRowIdx * ESTIMATED_ROW_HEIGHT_PX -
          scroller.clientHeight / 3,
      );
      scroller.scrollTop = targetScrollTop;
      setScrollTop(scroller.scrollTop);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const mark = rootEl?.querySelector<HTMLElement>(
            '[data-diff-find-current="true"]',
          );
          if (mark) {
            scrollTargetIntoView(mark, "hunk");
            scrollMarkHorizontallyIntoView(mark);
          }
        });
      });
    };

    if (wasCollapsed || neededExpand) {
      requestAnimationFrame(() => requestAnimationFrame(scrollCurrentIntoView));
    } else {
      requestAnimationFrame(scrollCurrentIntoView);
    }
  }

  function openFindBar(initialQuery?: string) {
    setOptionsOpen(false);
    setFindOpen(true);
    if (typeof initialQuery === "string") {
      setFindQuery(initialQuery);
    }
    queueMicrotask(() => {
      findInputEl?.focus();
      findInputEl?.select();
    });
  }

  function closeFindBar() {
    const wasInFind =
      findInputEl &&
      (document.activeElement === findInputEl ||
        rootEl?.querySelector("[data-diff-find-bar]")?.contains(document.activeElement));
    setFindOpen(false);
    setFindIdx(-1);
    if (wasInFind) {
      rootEl?.focus({ preventScroll: true });
    }
  }

  function stepFind(delta: 1 | -1) {
    const total = findTotal();
    if (total === 0) return;
    const cur = findIdx();
    const next =
      cur < 0
        ? delta === 1
          ? 0
          : total - 1
        : (cur + delta + total) % total;
    revealFindMatch(next);
  }

  let lastFindCriteria = "";
  createEffect(() => {
    if (!findOpen()) {
      lastFindCriteria = "";
      setFindIdx(-1);
      return;
    }
    const criteria = `${findCaseSensitive() ? "1" : "0"}:${findQuery().trim()}`;
    const list = findMatches();
    if (list.length === 0) {
      lastFindCriteria = criteria;
      setFindIdx(-1);
      return;
    }
    const cur = untrack(() => findIdx());
    if (criteria !== lastFindCriteria || cur < 0 || cur >= list.length) {
      lastFindCriteria = criteria;
      revealFindMatch(0);
    }
  });

  const activeHunkIndex = createMemo(() =>
    resolveActiveHunkIndex(hunks(), activeHunk()),
  );

  const activeHunkId = createMemo(() => {
    const idx = activeHunkIndex();
    const list = hunks();
    return idx >= 0 && idx < list.length ? list[idx]!.id : null;
  });

  const allCollapsed = createMemo(() => {
    const list = files();
    if (list.length === 0) return false;
    const set = collapsedFiles();
    return list.every((f) => set.has(f.path));
  });

  const activeCommit = createMemo<VcsCommitSummary | null>(() => {
    const id = selectedCommitId();
    if (!id) return null;
    return rangeCommits().find((c) => c.commit_id === id) ?? null;
  });

  const showCommitTabs = createMemo(
    () => rangeCommits().length > 1 || selectedCommitId() !== null,
  );

  function selectCommitTab(commitId: string | null) {
    if (commitId === selectedCommitId()) return;
    if (commitId === null) {
      const base = rangeBaseSpec();
      batch(() => {
        setSelectedCommitId(null);
        if (base) apply({ ...base });
      });
      return;
    }
    batch(() => {
      setSelectedCommitId(commitId);
      apply({ kind: "revision", rev: commitId });
    });
  }

  function isFileCollapsed(path: string): boolean {
    return collapsedFiles().has(path);
  }

  function setFileCollapsed(path: string, collapsed: boolean) {
    setCollapsedFiles((prev) => {
      if (prev.has(path) === collapsed) return prev;
      const next = new Set(prev);
      if (collapsed) next.add(path);
      else next.delete(path);
      return next;
    });
  }

  function toggleFile(path: string) {
    setFileCollapsed(path, !isFileCollapsed(path));
  }

  function isFileViewed(path: string): boolean {
    return viewedFiles().has(path);
  }

  function setFileViewed(path: string, viewed: boolean) {
    batch(() => {
      setViewedFiles((prev) => {
        if (prev.has(path) === viewed) return prev;
        const next = new Map(prev);
        if (viewed) {
          const fp =
            activeReviewFingerprints.get(path) ??
            (() => {
              const found = files().find((f) => f.path === path);
              return found ? computeDiffFileFingerprint(found) : "";
            })();
          next.set(path, fp);
        } else {
          next.delete(path);
        }
        return next;
      });
      setFileCollapsed(path, viewed);
    });
  }

  function setDirCollapsed(dirId: string, collapsed: boolean) {
    const setter = isTreeFiltering()
      ? setFilterCollapsedDirs
      : setCollapsedDirs;
    setter((prev) => {
      if (prev.has(dirId) === collapsed) return prev;
      const next = new Set(prev);
      if (collapsed) next.add(dirId);
      else next.delete(dirId);
      return next;
    });
  }

  function toggleDirCollapsed(dirId: string) {
    setDirCollapsed(dirId, !effectiveCollapsedDirs().has(dirId));
  }

  function scrollElementNearestEdge(
    container: HTMLElement | undefined,
    target: HTMLElement | undefined,
    pad = 4,
  ) {
    if (!container || !target || !container.isConnected || !target.isConnected) {
      return;
    }
    const cRect = container.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    if (tRect.height === 0 && tRect.width === 0) return;
    if (tRect.top < cRect.top + pad) {
      container.scrollTop = Math.max(
        0,
        container.scrollTop - (cRect.top + pad - tRect.top),
      );
    } else if (tRect.bottom > cRect.bottom - pad) {
      const maxScroll = Math.max(
        0,
        container.scrollHeight - container.clientHeight,
      );
      container.scrollTop = Math.min(
        maxScroll,
        container.scrollTop + (tRect.bottom - (cRect.bottom - pad)),
      );
    }
  }

  function focusTreeRow(key: string) {
    setFocusedTreeKey(key);
    requestAnimationFrame(() => {
      const btn = treeItemBtnEls.get(key);
      if (!btn) return;
      btn.focus({ preventScroll: true });
      scrollElementNearestEdge(
        fileListEl,
        btn.closest<HTMLElement>("[data-diff-file-item]") ?? btn,
        4,
      );
    });
  }

  function onDiffTreeKeyDown(ev: KeyboardEvent) {
    const action = nextDiffTreeAction(
      visibleTreeRows(),
      rovingTreeKey(),
      ev.key,
    );
    if (!action) return;
    ev.preventDefault();
    ev.stopPropagation();
    if (action.kind === "focus") {
      focusTreeRow(action.key);
    } else if (action.kind === "expand") {
      setDirCollapsed(action.dirId, false);
    } else if (action.kind === "collapse") {
      setDirCollapsed(action.dirId, true);
    } else if (action.kind === "activate") {
      if (action.row.kind === "dir") {
        toggleDirCollapsed(action.row.id);
      } else {
        setFocusedTreeKey(action.row.key);
        jumpToFile(action.row.path);
      }
    }
  }

  // Reveal collapsed ancestors and nearest-edge scroll active file row in sidebar without stealing focus.
  createEffect(() => {
    const path = activeFilePath();
    if (!path || !sidebarOpen()) return;
    const ancestors = findDiffTreeAncestorDirIds(untrack(fileTree), path);
    const collapsed = untrack(effectiveCollapsedDirs);
    let expandedAny = false;
    for (const dirId of ancestors) {
      if (collapsed.has(dirId)) {
        setDirCollapsed(dirId, false);
        expandedAny = true;
      }
    }
    const scrollRow = () => {
      const rowEl = treeFileRowEls.get(path);
      if (rowEl) {
        scrollElementNearestEdge(fileListEl, rowEl, 4);
      }
    };
    if (expandedAny) {
      requestAnimationFrame(() => requestAnimationFrame(scrollRow));
    } else {
      requestAnimationFrame(scrollRow);
    }
  });

  function toggleCollapseAll() {
    const list = files();
    if (list.length === 0) return;
    if (allCollapsed()) {
      setCollapsedFiles(new Set<string>());
    } else {
      setCollapsedFiles(new Set(list.map((f) => f.path)));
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
    const maxScroll = Math.max(
      0,
      container.scrollHeight - container.clientHeight,
    );

    if (mode === "hunk") {
      const comfortablyVisible =
        relTop >= 44 &&
        (relBottom <= container.clientHeight - 12 ||
          relTop <= container.clientHeight * 0.55);
      if (comfortablyVisible) return;
    }

    const offset = mode === "hunk" ? 44 : 8;
    const desiredTop = Math.max(
      0,
      Math.min(maxScroll, container.scrollTop + relTop - offset),
    );
    container.scrollTop = desiredTop;
  }

  function scrollMarkHorizontallyIntoView(target: HTMLElement) {
    target.scrollIntoView({ block: "nearest", inline: "nearest" });
    const hContainer = target.closest<HTMLElement>(".diff-text") ?? scroller;
    if (!hContainer) return;
    const maxScrollLeft = hContainer.scrollWidth - hContainer.clientWidth;
    if (maxScrollLeft <= 0) return;
    const cRect = hContainer.getBoundingClientRect();
    const tRect = target.getBoundingClientRect();
    const pad = 24;
    if (tRect.left < cRect.left + pad) {
      hContainer.scrollLeft = Math.max(
        0,
        hContainer.scrollLeft + (tRect.left - cRect.left) - pad,
      );
    } else if (tRect.right > cRect.right - pad) {
      hContainer.scrollLeft = Math.min(
        maxScrollLeft,
        hContainer.scrollLeft + (tRect.right - cRect.right) + pad,
      );
    }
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
    setActiveHunk({ filePath: target.filePath, hunkKey: target.hunkKey });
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

  function jumpToAdjacentFile(delta: 1 | -1) {
    const list = files();
    if (list.length === 0) return;
    const curPath = activeFilePath();
    const curIdx = curPath ? list.findIndex((f) => f.path === curPath) : -1;
    const nextIdx =
      curIdx < 0
        ? delta === 1
          ? 0
          : list.length - 1
        : (curIdx + delta + list.length) % list.length;
    jumpToFile(list[nextIdx]!.path);
  }

  function showJumpNotice(msg: string) {
    setJumpNotice(msg);
    if (jumpNoticeTimer !== undefined) window.clearTimeout(jumpNoticeTimer);
    jumpNoticeTimer = window.setTimeout(() => {
      setJumpNotice((cur) => (cur === msg ? null : cur));
    }, 4500);
  }

  function queryTargetLineEl(
    fileEl: HTMLElement,
    diff: DiffAnchor,
    allowFallback = false,
  ): HTMLElement | null {
    const targetLine = diff.startLine;
    if (targetLine == null) return null;
    if (effectiveMode() === "split") {
      let strict: HTMLElement | null = null;
      if (diff.side === "old") {
        strict = fileEl.querySelector<HTMLElement>(
          `.diff-split-cell[data-diff-side="old"][data-diff-line="${targetLine}"]`,
        );
      } else if (diff.side === "new") {
        strict = fileEl.querySelector<HTMLElement>(
          `.diff-split-cell[data-diff-side="new"][data-diff-line="${targetLine}"]`,
        );
      } else {
        strict =
          fileEl.querySelector<HTMLElement>(
            `.diff-split-cell.ctx[data-diff-side="new"][data-diff-line="${targetLine}"]`,
          ) ?? null;
        if (!strict) {
          // Canonical ctx numbering is `new_line ?? old_line`: only match an `old`
          // ctx cell when its row has no `new_line` (e.g. deleted file context).
          const oldCells = fileEl.querySelectorAll<HTMLElement>(
            `.diff-split-cell.ctx[data-diff-side="old"][data-diff-line="${targetLine}"]`,
          );
          for (const cell of oldCells) {
            const rowEl = cell.closest(".diff-split-row");
            const newCell = rowEl?.querySelector<HTMLElement>(
              `.diff-split-cell[data-diff-side="new"]`,
            );
            if (!newCell || !newCell.getAttribute("data-diff-line")) {
              strict = cell;
              break;
            }
          }
        }
      }
      if (strict || !allowFallback) return strict;
      return (
        fileEl.querySelector<HTMLElement>(
          `.diff-split-cell[data-diff-side="new"][data-diff-line="${targetLine}"]`,
        ) ??
        fileEl.querySelector<HTMLElement>(
          `.diff-split-cell[data-diff-line="${targetLine}"]`,
        )
      );
    }
    let strict: HTMLElement | null = null;
    if (diff.side === "old") {
      strict =
        fileEl.querySelector<HTMLElement>(
          `.diff-line[data-diff-side="old"][data-diff-line="${targetLine}"]`,
        ) ??
        fileEl
          .querySelector<HTMLElement>(
            `.diff-line[data-diff-side="ctx"] .ln-old[data-diff-old-line="${targetLine}"]`,
          )
          ?.closest<HTMLElement>(".diff-line") ??
        null;
    } else if (diff.side === "new") {
      strict =
        fileEl.querySelector<HTMLElement>(
          `.diff-line[data-diff-side="new"][data-diff-line="${targetLine}"]`,
        ) ??
        fileEl
          .querySelector<HTMLElement>(
            `.diff-line[data-diff-side="ctx"] .ln-new[data-diff-new-line="${targetLine}"]`,
          )
          ?.closest<HTMLElement>(".diff-line") ??
        null;
    } else {
      // Unified context rows already store canonical `new_line ?? old_line` in `data-diff-line`.
      strict =
        fileEl.querySelector<HTMLElement>(
          `.diff-line[data-diff-side="ctx"][data-diff-line="${targetLine}"]`,
        ) ?? null;
    }
    if (strict || !allowFallback) return strict;
    return fileEl.querySelector<HTMLElement>(
      `.diff-line[data-diff-line="${targetLine}"]`,
    );
  }

  function findVirtualizedTargetRow(
    file: DiffFileEntry,
    diff: DiffAnchor,
  ): { hunkIdx: number; rowIdx: number } | null {
    const targetLine = diff.startLine;
    if (targetLine == null) return null;
    const isSplit = effectiveMode() === "split";
    const wantSide = diff.side;
    const displayHunks = displayFileMap().get(file.path)?.hunks ?? [];
    for (const hunk of displayHunks) {
      const hi = hunk.origHunkIndex;
      if (isSplit) {
        const rows = buildSplitRows(hunk.lines);
        for (let ri = 0; ri < rows.length; ri += 1) {
          const row = rows[ri]!;
          if (wantSide === "old") {
            if (row.left?.old_line === targetLine) return { hunkIdx: hi, rowIdx: ri };
          } else if (wantSide === "new") {
            if (row.right?.new_line === targetLine) return { hunkIdx: hi, rowIdx: ri };
          } else {
            const ctxLine =
              row.right?.kind === "context"
                ? row.right
                : row.left?.kind === "context"
                  ? row.left
                  : null;
            if (ctxLine && (ctxLine.new_line ?? ctxLine.old_line) === targetLine) {
              return { hunkIdx: hi, rowIdx: ri };
            }
          }
        }
      } else {
        for (let li = 0; li < hunk.lines.length; li += 1) {
          const l = hunk.lines[li]!;
          if (wantSide === "ctx") {
            if (
              l.kind === "context" &&
              (l.new_line ?? l.old_line) === targetLine
            ) {
              return { hunkIdx: hi, rowIdx: li };
            }
            continue;
          }
          const num = wantSide === "old" ? l.old_line : l.new_line;
          if (num === targetLine) {
            return { hunkIdx: hi, rowIdx: li };
          }
        }
      }
    }
    return null;
  }

  function jumpToDiffReference(item: ReferenceItem) {
    const diff = item.diff;
    if (!diff) return;
    if (item.stale) {
      showJumpNotice(
        "This comment is stale because its lines no longer match the current diff.",
      );
      return;
    }
    const targetWs = diff.workspace ?? null;
    if (targetWs && !workspacesLoaded()) {
      setPendingJumpRef({
        uid: item.uid,
        workspace: targetWs,
        sessionKey: p.view.session_key,
      });
      void refreshWorkspaces();
      showJumpNotice(`Loading workspace ${workspaceLabel(targetWs)}…`);
      return;
    }
    const currentWs = loadedWorkspace() ?? null;
    if (targetWs !== currentWs) {
      const targetWsValue = targetWs ?? "";
      if (targetWs && !workspaces().includes(targetWs)) {
        showJumpNotice(
          `Workspace "${workspaceLabel(targetWs)}" is not available in this session.`,
        );
        return;
      }
      setPendingJumpRef({
        uid: item.uid,
        workspace: targetWs,
        sessionKey: p.view.session_key,
      });
      selectWorkspace(targetWsValue, { fromPendingJump: true });
      showJumpNotice(
        targetWs
          ? `Switching to workspace ${workspaceLabel(targetWs)}…`
          : "Switching to default workspace…",
      );
      return;
    }
    if (!diffDoc() || isStale()) {
      setPendingJumpRef({
        uid: item.uid,
        workspace: targetWs,
        sessionKey: p.view.session_key,
      });
      return;
    }
    const fileIndex = files().findIndex((f) => f.path === diff.filePath);
    if (fileIndex < 0) {
      showJumpNotice(`"${diff.filePath}" is not in the current diff view.`);
      return;
    }
    const targetFile = files()[fileIndex]!;
    if (fileIndex >= visibleFileLimit()) {
      setVisibleFileLimit(fileIndex + 1);
    }
    if (isFileCollapsed(diff.filePath)) {
      setFileCollapsed(diff.filePath, false);
    }
    setActiveFilePath(diff.filePath);

    const applyHighlight = (elToScroll: HTMLElement, hasLine: boolean) => {
      scrollTargetIntoView(elToScroll, hasLine ? "hunk" : "file");
      elToScroll.classList.add("target");
      window.setTimeout(() => elToScroll.classList.remove("target"), 1600);
    };

    const highlightTarget = () => {
      const fileEl = fileEls.get(diff.filePath);
      if (!fileEl) return;
      const directEl = queryTargetLineEl(fileEl, diff, false);
      if (directEl) {
        applyHighlight(directEl, true);
        return;
      }
      // If the row is virtualized out of the DOM, scroll the hunk into the rendered window first.
      const located = findVirtualizedTargetRow(targetFile, diff);
      if (located && scroller) {
        const hunkEl = hunkEls.get(`${fileIndex}:${located.hunkIdx}`);
        const blockEl = hunkEl?.querySelector<HTMLElement>(".diff-lines-block");
        if (blockEl) {
          clearPaneScrollLock(scrollKey());
          const scrollerRect = scroller.getBoundingClientRect();
          const blockRect = blockEl.getBoundingClientRect();
          const blockTopInScroller =
            scroller.scrollTop + (blockRect.top - scrollerRect.top);
          const targetScrollTop = Math.max(
            0,
            blockTopInScroller +
              located.rowIdx * ESTIMATED_ROW_HEIGHT_PX -
              scroller.clientHeight / 3,
          );
          scroller.scrollTop = targetScrollTop;
          setScrollTop(scroller.scrollTop);
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const latestFileEl = fileEls.get(diff.filePath);
              if (!latestFileEl) return;
              const renderedEl = queryTargetLineEl(latestFileEl, diff, true);
              applyHighlight(renderedEl ?? latestFileEl, !!renderedEl);
            });
          });
          return;
        }
      }
      const fallbackEl = queryTargetLineEl(fileEl, diff, true);
      applyHighlight(fallbackEl ?? fileEl, !!fallbackEl);
    };
    requestAnimationFrame(() => requestAnimationFrame(highlightTarget));
  }

  async function copyFilePath(path: string) {
    const ok = await writeClipboard(path);
    if (!ok) {
      if (copyFileTimer !== undefined) window.clearTimeout(copyFileTimer);
      setCopiedFilePath((cur) => (cur === path ? null : cur));
      showJumpNotice("Clipboard copy failed.");
      return;
    }
    setCopiedFilePath(path);
    if (copyFileTimer !== undefined) window.clearTimeout(copyFileTimer);
    copyFileTimer = window.setTimeout(() => {
      setCopiedFilePath((cur) => (cur === path ? null : cur));
    }, 1500);
  }

  function isDiffNavScoped(): boolean {
    if (!rootEl?.isConnected || rootEl.offsetParent === null) return false;
    const active = document.activeElement;
    if (active instanceof HTMLElement && rootEl.contains(active)) {
      return true;
    }
    if (rootEl.closest('[data-workbench-layout="full"]')) {
      if (
        !(active instanceof HTMLElement) ||
        active === document.body ||
        active === document.documentElement ||
        rootEl.contains(active)
      ) {
        return true;
      }
    }
    return false;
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
    } else if (formRect.top < containerRect.top + 44) {
      container.scrollTop -= containerRect.top + 44 - formRect.top;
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
    const draft = selectionDraft();
    if (mode && draft) {
      scheduleEnsureCommentFormInView();
    }
  });

  createEffect(() => {
    const doc = diffDoc();
    if (!doc || isStale()) return;
    const gaps = expandedGaps();
    const extraByFile: Record<string, DiffLineEntry[]> = Object.create(null);
    for (const [gapKey, state] of Object.entries(gaps)) {
      if (!state.lines.length) continue;
      const sepIdx = gapKey.lastIndexOf(":");
      if (sepIdx <= 0) continue;
      const filePath = gapKey.slice(0, sepIdx);
      (extraByFile[filePath] ??= []).push(...state.lines);
    }
    reanchorDiffReferences(
      p.view.session_key,
      doc,
      loadedWorkspace(),
      extraByFile,
      loadedSpec() ? diffComparisonScopeKey(loadedSpec()!) : null,
    );
  });

  createEffect(() => {
    const pending = pendingJumpRef();
    if (!pending) return;
    if (pending.sessionKey !== p.view.session_key) {
      setPendingJumpRef(null);
      return;
    }
    if (pending.workspace && !workspacesLoaded()) return;
    if (pending.workspace !== (requestedWorkspace() ?? null)) {
      if (pending.workspace && !workspaces().includes(pending.workspace)) {
        setPendingJumpRef(null);
        showJumpNotice(
          `Workspace "${workspaceLabel(pending.workspace)}" is not available in this session.`,
        );
        return;
      }
      selectWorkspace(pending.workspace ?? "", { fromPendingJump: true });
      return;
    }
    const res = data();
    if (!res || isStale()) return;
    if ((loadedWorkspace() ?? null) !== pending.workspace) return;
    if (!res.ok) {
      setPendingJumpRef(null);
      return;
    }
    setPendingJumpRef(null);
    const found = getSessionReferences(p.view.session_key).find(
      (r) => r.uid === pending.uid,
    );
    if (found) {
      jumpToDiffReference(found);
    }
  });

  function optionsMenuMount(): Element {
    return (
      optionsBtnEl?.closest(".shell") ??
      document.querySelector(".shell") ??
      document.body
    );
  }

  function updateOptionsMenuPos() {
    if (!optionsBtnEl) return;
    const rect = optionsBtnEl.getBoundingClientRect();
    const pad = 8;
    const gap = 4;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const menuRect = optionsMenuEl?.isConnected
      ? optionsMenuEl.getBoundingClientRect()
      : null;
    const width =
      menuRect && menuRect.width > 0
        ? menuRect.width
        : Math.min(236, Math.max(180, vw - pad * 2));
    const height = menuRect && menuRect.height > 0 ? menuRect.height : 260;

    const rawLeft = rect.right - width;
    const left = Math.round(
      Math.max(pad, Math.min(rawLeft, Math.max(pad, vw - width - pad))),
    );

    const spaceBelow = vh - rect.bottom - gap - pad;
    const spaceAbove = rect.top - gap - pad;
    let top: number;
    let maxHeight: number;
    if (spaceBelow >= height || spaceBelow >= spaceAbove) {
      top = Math.round(Math.max(pad, Math.min(rect.bottom + gap, vh - pad - 40)));
      maxHeight = Math.round(Math.max(120, vh - top - pad));
    } else {
      maxHeight = Math.round(Math.max(120, spaceAbove));
      const clampedH = Math.min(height, maxHeight);
      top = Math.round(Math.max(pad, rect.top - gap - clampedH));
    }
    setOptionsMenuPos({ top, left, maxHeight });
  }

  function getOptionsMenuItems(): HTMLButtonElement[] {
    if (!optionsMenuEl) return [];
    return Array.from(
      optionsMenuEl.querySelectorAll<HTMLButtonElement>("button:not([disabled])"),
    ).filter((el) => el.offsetParent !== null);
  }

  function focusOptionsMenuItem(target: "first" | "last" | "next" | "prev") {
    const items = getOptionsMenuItems();
    if (items.length === 0) return;
    const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIdx: number;
    if (target === "first") {
      nextIdx = 0;
    } else if (target === "last") {
      nextIdx = items.length - 1;
    } else if (target === "next") {
      nextIdx = curIdx < 0 ? 0 : (curIdx + 1) % items.length;
    } else {
      nextIdx = curIdx < 0 ? items.length - 1 : (curIdx - 1 + items.length) % items.length;
    }
    const nextEl = items[nextIdx];
    if (!nextEl) return;
    nextEl.focus({ preventScroll: true });
    scrollElementNearestEdge(optionsMenuEl, nextEl, 4);
  }

  createEffect(() => {
    if (!optionsOpen()) {
      optionsMenuEl = undefined;
      return;
    }
    updateOptionsMenuPos();
    const rafId = requestAnimationFrame(() => updateOptionsMenuPos());
    const onReflow = () => updateOptionsMenuPos();
    const onPointerDown = (ev: PointerEvent) => {
      if (ev.target instanceof Node) {
        if (optionsWrapEl?.contains(ev.target)) return;
        if (optionsMenuEl?.contains(ev.target)) return;
      }
      setOptionsOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onReflow);
    window.addEventListener("scroll", onReflow, true);
    onCleanup(() => {
      cancelAnimationFrame(rafId);
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onReflow);
      window.removeEventListener("scroll", onReflow, true);
    });
  });

  onMount(() => {
    const onResize = () => {
      setViewportWidth(window.innerWidth);
      if (scroller) {
        setContainerWidth(scroller.clientWidth);
        setScrollerHeight(scroller.clientHeight || 600);
      }
      if (rootEl) setViewerWidth(rootEl.clientWidth);
      if (selectionDraft()) {
        scheduleEnsureCommentFormInView();
      }
    };
    window.addEventListener("resize", onResize);
    onCleanup(() => {
      window.removeEventListener("resize", onResize);
      if (copyFileTimer !== undefined) window.clearTimeout(copyFileTimer);
      if (jumpNoticeTimer !== undefined) window.clearTimeout(jumpNoticeTimer);
      if (commentScrollRaf) {
        cancelAnimationFrame(commentScrollRaf);
        commentScrollRaf = 0;
      }
      if (scrollRaf) {
        cancelAnimationFrame(scrollRaf);
        scrollRaf = 0;
      }
    });

    if (typeof ResizeObserver !== "undefined") {
      if (scroller) {
        setContainerWidth(scroller.clientWidth);
        setScrollerHeight(scroller.clientHeight || 600);
      }
      if (rootEl) {
        setViewerWidth(rootEl.clientWidth);
      }
      const ro = new ResizeObserver(() => {
        if (scroller) {
          setContainerWidth(scroller.clientWidth);
          setScrollerHeight(scroller.clientHeight || 600);
        }
        if (rootEl) {
          setViewerWidth(rootEl.clientWidth);
        }
        if (selectionDraft()) {
          scheduleEnsureCommentFormInView();
        }
      });
      if (scroller) ro.observe(scroller);
      if (rootEl) ro.observe(rootEl);
      onCleanup(() => ro.disconnect());
    }

    const onCaptureKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || isImeEvent(ev) || hasOpenModal()) return;
      if (isRecordingShortcut()) return;
      if (!rootEl?.isConnected || rootEl.offsetParent === null) return;
      const myPane = rootEl.closest("[data-pane]");
      if (myPane?.hasAttribute("hidden")) return;

      const active = document.activeElement;
      const inRoot =
        (active instanceof Node && rootEl.contains(active)) ||
        (ev.target instanceof Node && rootEl.contains(ev.target));

      if (
        findOpen() &&
        (ev.metaKey || ev.ctrlKey) &&
        !ev.altKey &&
        ev.code === "KeyG"
      ) {
        if (!inRoot && !isDiffNavScoped()) return;
        ev.preventDefault();
        ev.stopPropagation();
        stepFind(ev.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);

    const isDiffEscapeContext = (
      ev: KeyboardEvent,
      includeOptionsMenu: boolean,
    ) => {
      if (hasOpenModal() || isRecordingShortcut()) return false;
      if (!rootEl?.isConnected || rootEl.offsetParent === null) return false;
      const myPane = rootEl.closest("[data-pane]");
      if (myPane?.hasAttribute("hidden")) return false;
      const active = document.activeElement;
      const inRoot =
        (active instanceof Node && rootEl.contains(active)) ||
        (ev.target instanceof Node && rootEl.contains(ev.target));
      const inOptionsMenu =
        includeOptionsMenu &&
        optionsOpen() &&
        ((active instanceof Node && !!optionsMenuEl?.contains(active)) ||
          (ev.target instanceof Node && !!optionsMenuEl?.contains(ev.target)));
      return inRoot || inOptionsMenu || isDiffNavScoped();
    };

    const disposeOptionsEscapeScope = registerInteractionScope({
      id: `diff-options:${p.pane.id}`,
      layer: "transient",
      isActive: (ev) => optionsOpen() && isDiffEscapeContext(ev, true),
      onEscape: () => {
        setOptionsOpen(false);
        optionsBtnEl?.focus();
        return true;
      },
    });

    const disposeFindEscapeScope = registerInteractionScope({
      id: `diff-find:${p.pane.id}`,
      layer: "pane",
      isActive: (ev) => findOpen() && isDiffEscapeContext(ev, false),
      onEscape: () => {
        closeFindBar();
        return true;
      },
    });

    const disposePaneHandle = registerPaneHandle({
      paneId: p.pane.id,
      paneKind: "diff",
      sessionKey: () => p.view.session_key,
      root: () => rootEl ?? null,
      paneEl: () => rootEl?.closest<HTMLElement>("[data-pane]") ?? null,
      isActive: () =>
        !!rootEl?.isConnected &&
        rootEl.offsetParent !== null &&
        !rootEl.closest("[data-pane]")?.hasAttribute("hidden"),
      aliases: () => [p.pane.id, "diff"],
      find: (query) => {
        openFindBar(query);
        return true;
      },
    });

    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || isImeEvent(ev)) return;
      if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
      if (!isDiffNavScoped()) return;
      if (isRecordingShortcut() || isInNonNavigableContext(ev.target)) return;
      if (ev.key === "n" || ev.key === "j" || ev.key === "p" || ev.key === "k") {
        if (hunks().length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        jumpToHunk(ev.key === "n" || ev.key === "j" ? 1 : -1);
      } else if (ev.key === "]" || ev.key === "[") {
        if (files().length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        jumpToAdjacentFile(ev.key === "]" ? 1 : -1);
      } else if (ev.key === "w") {
        ev.preventDefault();
        ev.stopPropagation();
        toggleWrap();
      } else if (ev.key === "b") {
        ev.preventDefault();
        ev.stopPropagation();
        toggleSidebar();
      } else if (ev.key === "c") {
        if (isStale() || hunks().length === 0) return;
        ev.preventDefault();
        ev.stopPropagation();
        openKeyboardCommentForActiveContext();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const onPointerUp = () => {
      if (dragState()) {
        finalizeDragSelection();
      }
    };
    window.addEventListener("pointerup", onPointerUp);

    const onJumpDiffRef = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ session_key?: string; uid?: string }>
      ).detail;
      if (!detail?.uid) return;
      if (detail.session_key && detail.session_key !== p.view.session_key)
        return;
      const found = getSessionReferences(p.view.session_key).find(
        (r) => r.uid === detail.uid,
      );
      if (found) jumpToDiffReference(found);
    };
    window.addEventListener("pt-diff-jump-ref", onJumpDiffRef);

    onCleanup(() => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      disposeOptionsEscapeScope();
      disposeFindEscapeScope();
      disposePaneHandle();
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pt-diff-jump-ref", onJumpDiffRef);
    });
  });

  function onScrollerScroll() {
    if (!scroller || scrollRaf) return;
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      if (scroller) {
        setScrollTop(scroller.scrollTop);
      }
    });
  }

  function buildSelectionDraftFromRange(
    filePath: string,
    revLabel: string,
    side: "old" | "new" | "ctx",
    hunkLines: DisplayDiffLine[],
    lo: number,
    hi: number,
    splitCol?: "left" | "right",
  ): DiffSelectionDraft | null {
    const rawSlice: DisplayDiffLine[] = [];
    for (let i = lo; i <= hi; i += 1) {
      const l = hunkLines[i];
      if (l) rawSlice.push(l);
    }
    if (rawSlice.length === 0) return null;

    // Choose effectiveSide FIRST so quote, endpoints, and context come exclusively from that side.
    const effectiveSide: "old" | "new" | "ctx" = (() => {
      if (splitCol) return splitCol === "left" ? "old" : "new";
      if (rawSlice.length === 1) return side;
      const hasRealAdd = rawSlice.some((l) => l.kind === "add");
      const hasRealDel = rawSlice.some((l) => l.kind === "del");
      if (hasRealDel && !hasRealAdd) return "old";
      if (hasRealAdd) return "new";
      const hasOnlyNewWs = rawSlice.some(
        (l) => l.wsCollapsed === "new" && l.old_line == null,
      );
      const hasOnlyOldWs = rawSlice.some(
        (l) => l.wsCollapsed === "old" && l.new_line == null,
      );
      if (hasOnlyOldWs && !hasOnlyNewWs) return "old";
      if (hasOnlyNewWs) return "new";
      if (rawSlice.some((l) => l.wsCollapsed === "new")) return "new";
      if (rawSlice.some((l) => l.wsCollapsed === "old")) return "old";
      return "ctx";
    })();

    const picked: Array<{
      num: number | null;
      text: string;
      line: DisplayDiffLine;
      idx: number;
    }> = [];
    for (let i = lo; i <= hi; i += 1) {
      const l = hunkLines[i];
      if (!l || !lineBelongsToSide(l, effectiveSide)) continue;
      picked.push({
        num: lineNumForSide(l, effectiveSide),
        text: lineTextForSide(l, effectiveSide),
        line: l,
        idx: i,
      });
    }
    if (picked.length === 0) return null;
    const first = picked[0]!;
    const last = picked[picked.length - 1]!;
    const startLine = first.num;
    const endLine = last.num;
    const keySide: "old" | "new" =
      effectiveSide === "old"
        ? "old"
        : last.line.new_line != null
          ? "new"
          : "old";
    const endKey = commentLineKey(
      filePath,
      keySide,
      keySide === "old"
        ? last.line.old_line
        : (last.line.new_line ?? last.line.old_line),
    );
    let beforeText: string | undefined;
    for (let i = first.idx - 1; i >= 0; i -= 1) {
      const cand = hunkLines[i];
      if (cand && lineBelongsToSide(cand, effectiveSide)) {
        beforeText = lineTextForSide(cand, effectiveSide);
        break;
      }
    }
    let afterText: string | undefined;
    for (let i = last.idx + 1; i < hunkLines.length; i += 1) {
      const cand = hunkLines[i];
      if (cand && lineBelongsToSide(cand, effectiveSide)) {
        afterText = lineTextForSide(cand, effectiveSide);
        break;
      }
    }
    return {
      key: endKey,
      sessionKey: p.view.session_key,
      workspace: loadedWorkspace(),
      filePath,
      revLabel,
      side: effectiveSide,
      startLine,
      endLine,
      lines: picked.map((p) => p.text),
      beforeText,
      afterText,
    };
  }

  function startLineDrag(
    ev: PointerEvent,
    filePath: string,
    blockId: string,
    revLabel: string,
    side: "old" | "new" | "ctx",
    hunkLines: DisplayDiffLine[],
    idx: number,
    splitCol?: "left" | "right",
  ) {
    if (isStale() || ev.button !== 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    setDragState({
      filePath,
      blockId,
      revLabel,
      side,
      hunkLines,
      anchorIdx: idx,
      currentIdx: idx,
      moved: false,
      splitCol,
    });
  }

  function extendLineDrag(
    filePath: string,
    blockId: string,
    idx: number,
    splitCol?: "left" | "right",
  ) {
    const d = dragState();
    if (!d) return;
    if (d.filePath !== filePath || d.blockId !== blockId) return;
    if (d.splitCol && splitCol && d.splitCol !== splitCol) return;
    if (d.currentIdx === idx) return;
    setDragState({ ...d, currentIdx: idx, moved: true });
  }

  function openKeyboardCommentForActiveContext() {
    const doc = diffDoc();
    if (!doc || isStale()) return;
    const hunkList = hunks();
    if (hunkList.length === 0) return;

    const activePath = activeFilePath();
    let targetIdx = activeHunkIndex();
    if (
      targetIdx < 0 ||
      targetIdx >= hunkList.length ||
      (activePath && hunkList[targetIdx]!.filePath !== activePath)
    ) {
      if (activePath) {
        targetIdx = hunkList.findIndex((h) => h.filePath === activePath);
      }
      if (targetIdx < 0) targetIdx = 0;
    }
    const targetHunk = hunkList[targetIdx];
    if (!targetHunk) return;

    setActiveHunk({
      filePath: targetHunk.filePath,
      hunkKey: targetHunk.hunkKey,
    });
    setActiveFilePath(targetHunk.filePath);

    const neededExpand = targetHunk.fileIndex >= visibleFileLimit();
    if (neededExpand) {
      setVisibleFileLimit(targetHunk.fileIndex + 1);
    }
    const wasCollapsed = isFileCollapsed(targetHunk.filePath);
    if (wasCollapsed) {
      setFileCollapsed(targetHunk.filePath, false);
    }

    const displayHunk = displayFileMap()
      .get(targetHunk.filePath)
      ?.hunks.find((h) => h.origHunkIndex === targetHunk.hunkIndex);
    if (!displayHunk || displayHunk.lines.length === 0) return;

    let lineIdx = displayHunk.lines.findIndex(
      (l) => l.kind === "add" || l.kind === "del",
    );
    if (lineIdx < 0) lineIdx = 0;
    const line = displayHunk.lines[lineIdx]!;
    const side: "old" | "new" | "ctx" =
      line.wsCollapsed ??
      (line.kind === "del" ? "old" : line.kind === "add" ? "new" : "ctx");
    const splitCol: "left" | "right" | undefined =
      effectiveMode() === "split"
        ? side === "old"
          ? "left"
          : "right"
        : undefined;
    const draft = buildSelectionDraftFromRange(
      targetHunk.filePath,
      doc.spec_label,
      side,
      displayHunk.lines,
      lineIdx,
      lineIdx,
      splitCol,
    );
    if (!draft) return;

    const openDraft = () => {
      openSelectionDraft(draft, false);
      scheduleEnsureCommentFormInView();
    };
    if (wasCollapsed || neededExpand) {
      requestAnimationFrame(() => requestAnimationFrame(openDraft));
    } else {
      openDraft();
    }
  }

  function openSelectionDraft(draft: DiffSelectionDraft, allowToggle: boolean) {
    if (isStale()) return;
    const cur = selectionDraft();
    if (
      allowToggle &&
      cur &&
      diffCommentDraftKey(cur) === diffCommentDraftKey(draft)
    ) {
      setSelectionDraft(null);
      setDraftFocusToken(0);
      return;
    }
    setDraftFocusToken(++nextDraftFocusToken);
    setSelectionDraft(draft);
    window.dispatchEvent(
      new CustomEvent("pt-pin-tab", {
        detail: {
          session_key: p.view.session_key,
          pane_id: p.pane.id,
        },
      }),
    );
  }

  function cancelSelectionDraft(draft: DiffSelectionDraft) {
    const wasInRoot =
      !!rootEl &&
      document.activeElement instanceof Node &&
      rootEl.contains(document.activeElement);
    clearDiffDraftNote(diffCommentDraftKey(draft));
    setSelectionDraft((cur) => (cur === draft ? null : cur));
    setDraftFocusToken(0);
    if (
      wasInRoot &&
      rootEl?.isConnected &&
      (!document.activeElement ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement)
    ) {
      rootEl.focus({ preventScroll: true });
    }
  }

  function finalizeDragSelection() {
    const d = dragState();
    setDragState(null);
    if (!d) return;
    lastPointerFinalizeMs = Date.now();
    const lo = Math.min(d.anchorIdx, d.currentIdx);
    const hi = Math.max(d.anchorIdx, d.currentIdx);
    const draft = buildSelectionDraftFromRange(
      d.filePath,
      d.revLabel,
      d.side,
      d.hunkLines,
      lo,
      hi,
      d.splitCol,
    );
    if (!draft) return;
    openSelectionDraft(draft, !d.moved);
  }

  function isLineInActiveRange(
    filePath: string,
    blockId: string,
    idx: number,
    line: DiffLineEntry,
    lineNum: number | null,
    splitCol?: "left" | "right",
  ): boolean {
    const d = dragState();
    if (d && d.filePath === filePath && d.blockId === blockId) {
      if (d.splitCol && splitCol && d.splitCol !== splitCol) return false;
      const lo = Math.min(d.anchorIdx, d.currentIdx);
      const hi = Math.max(d.anchorIdx, d.currentIdx);
      if (idx >= lo && idx <= hi) return true;
    }
    const sel = selectionDraft();
    if (
      sel &&
      sel.filePath === filePath &&
      sel.startLine != null &&
      sel.endLine != null
    ) {
      let effectiveLineNum: number | null;
      if (splitCol) {
        const wantSide = splitCol === "left" ? "old" : "new";
        const selSplitSide = sel.side === "ctx" ? "new" : sel.side;
        if (selSplitSide !== wantSide) return false;
        if (!lineBelongsToSide(line, sel.side)) return false;
        effectiveLineNum = lineNum;
      } else {
        if (!lineBelongsToSide(line, sel.side)) return false;
        effectiveLineNum = lineNumForSide(line, sel.side);
      }
      if (effectiveLineNum == null) return false;
      const lo = Math.min(sel.startLine, sel.endLine);
      const hi = Math.max(sel.startLine, sel.endLine);
      return effectiveLineNum >= lo && effectiveLineNum <= hi;
    }
    return false;
  }

  function restoreDiffFocusIfDropped(wasInRoot: boolean) {
    if (
      wasInRoot &&
      rootEl?.isConnected &&
      (!document.activeElement ||
        document.activeElement === document.body ||
        document.activeElement === document.documentElement ||
        !rootEl.contains(document.activeElement))
    ) {
      rootEl.focus({ preventScroll: true });
    }
  }

  function submitReviewSelection(
    ev: Event | null,
    draft: DiffSelectionDraft,
    mode: "comment" | "quote",
  ) {
    ev?.preventDefault();
    if (isStale()) return;
    const wasInRoot =
      !!rootEl &&
      document.activeElement instanceof Node &&
      rootEl.contains(document.activeElement);
    const doc = diffDoc();
    const ws = loadedWorkspace();
    const extraBlocks: DiffLineEntry[][] = [];
    for (const [gapKey, state] of Object.entries(expandedGaps())) {
      if (!state.lines.length) continue;
      const sepIdx = gapKey.lastIndexOf(":");
      if (sepIdx <= 0) continue;
      if (gapKey.slice(0, sepIdx) === draft.filePath) {
        extraBlocks.push(state.lines);
      }
    }
    if (!doc || !draftMatchesDoc(draft, p.view.session_key, ws, doc, extraBlocks)) {
      setSelectionDraft(null);
      setDraftFocusToken(0);
      restoreDiffFocusIfDropped(wasInRoot);
      return;
    }
    const draftKey = diffCommentDraftKey(draft);
    const note = mode === "quote" ? "" : getDiffDraftNote(draftKey).trim();
    if (mode === "comment" && !note) return;
    const anchorObj: DiffAnchor = {
      filePath: draft.filePath,
      side: draft.side,
      startLine: draft.startLine,
      endLine: draft.endLine,
      revLabel: draft.revLabel,
      comparisonScope: loadedSpec()
        ? diffComparisonScopeKey(loadedSpec()!)
        : null,
      workspace: ws,
      resolvedFromCommit: doc.resolved_from_commit ?? null,
      resolvedToCommit: doc.resolved_to_commit ?? null,
      quote: draft.lines.join("\n"),
      beforeText: draft.beforeText,
      afterText: draft.afterText,
    };
    const { origin, shortLabel } = buildDiffReferenceLabels(anchorObj);
    addReference(p.view.session_key, {
      source: "diff",
      title: shortLabel,
      text: anchorObj.quote,
      note,
      pane: p.pane.id,
      anchor: origin,
      diff: anchorObj,
    });
    if (mode === "comment") clearDiffDraftNote(draftKey);
    setSelectionDraft(null);
    setDraftFocusToken(0);
    restoreDiffFocusIfDropped(wasInRoot);
  }

  function renderInlineComments(items: ReferenceItem[]) {
    return (
      <div class="diff-inline-comments" data-diff-inline-comments>
        <For each={items}>
          {(item) => {
            const isEditing = () => editingInlineUid() === item.uid;
            const rangeLabel = () =>
              item.diff
                ? formatDiffLineRange(
                    item.diff.side,
                    item.diff.startLine,
                    item.diff.endLine,
                  )
                : item.title;
            return (
              <div
                class="diff-inline-comment"
                data-diff-inline-comment={item.uid}
              >
                <div class="diff-inline-comment-head">
                  <span class="diff-inline-comment-meta">
                    <MessageSquare aria-hidden="true" />
                    <span class="diff-inline-comment-range mono">
                      {rangeLabel()}
                    </span>
                  </span>
                  <div class="diff-inline-comment-actions">
                    <button
                      type="button"
                      class="diff-review-action-btn"
                      data-diff-inline-comment-edit
                      title="Edit comment"
                      aria-label="Edit comment"
                      onClick={() => {
                        const draftKey = trayCommentDraftKey(
                          p.view.session_key,
                          item.uid,
                        );
                        setInlineEditFocusToken(++nextInlineEditFocusToken);
                        setEditingInlineUid(item.uid);
                        setEditingInlineNote(
                          getCommentDraft(draftKey) || item.note,
                        );
                      }}
                    >
                      <Pencil />
                    </button>
                    <button
                      type="button"
                      class="diff-review-action-btn"
                      data-diff-inline-comment-delete
                      title="Delete comment"
                      aria-label="Delete comment"
                      onClick={() => {
                        const wasInRoot =
                          !!rootEl &&
                          document.activeElement instanceof Node &&
                          rootEl.contains(document.activeElement);
                        if (editingInlineUid() === item.uid) {
                          setEditingInlineUid(null);
                        }
                        if (editingTrayUid() === item.uid) {
                          setEditingTrayUid(null);
                        }
                        removeReference(p.view.session_key, item.uid);
                        restoreDiffFocusIfDropped(wasInRoot);
                      }}
                    >
                      <Trash2 />
                    </button>
                  </div>
                </div>
                <Show
                  when={isEditing()}
                  fallback={
                    <div
                      class="diff-inline-comment-note"
                      data-diff-inline-comment-note
                    >
                      {item.note || (
                        <span class="muted">Quoted reference</span>
                      )}
                    </div>
                  }
                >
                  <form
                    class="diff-inline-comment-edit-form"
                    onSubmit={(ev) => {
                      ev.preventDefault();
                      const wasInRoot =
                        !!rootEl &&
                        document.activeElement instanceof Node &&
                        rootEl.contains(document.activeElement);
                      clearCommentDraft(
                        trayCommentDraftKey(p.view.session_key, item.uid),
                      );
                      updateReference(p.view.session_key, item.uid, {
                        note: editingInlineNote().trim(),
                      });
                      setEditingInlineUid(null);
                      setInlineEditFocusToken(0);
                      restoreDiffFocusIfDropped(wasInRoot);
                    }}
                  >
                    <CommentEditor
                      class="fill"
                      ariaLabel="Edit inline review comment"
                      placeholder="Add a comment…"
                      value={editingInlineNote()}
                      onInput={(val) => {
                        setEditingInlineNote(val);
                        recordCommentDraftEdit(
                          trayCommentDraftKey(p.view.session_key, item.uid),
                          val,
                        );
                      }}
                      onSubmit={() => {
                        const wasInRoot =
                          !!rootEl &&
                          document.activeElement instanceof Node &&
                          rootEl.contains(document.activeElement);
                        clearCommentDraft(
                          trayCommentDraftKey(p.view.session_key, item.uid),
                        );
                        updateReference(p.view.session_key, item.uid, {
                          note: editingInlineNote().trim(),
                        });
                        setEditingInlineUid(null);
                        setInlineEditFocusToken(0);
                        restoreDiffFocusIfDropped(wasInRoot);
                      }}
                      onCancel={() => {
                        const wasInRoot =
                          !!rootEl &&
                          document.activeElement instanceof Node &&
                          rootEl.contains(document.activeElement);
                        clearCommentDraft(
                          trayCommentDraftKey(p.view.session_key, item.uid),
                        );
                        setEditingInlineUid(null);
                        setInlineEditFocusToken(0);
                        restoreDiffFocusIfDropped(wasInRoot);
                      }}
                      focusToken={inlineEditFocusToken()}
                      onAutoFocused={(tok) => {
                        if (inlineEditFocusToken() === tok) {
                          setInlineEditFocusToken(0);
                        }
                      }}
                    />
                    <div class="diff-comment-form-actions">
                      <button type="submit" class="primary">
                        Save
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const wasInRoot =
                            !!rootEl &&
                            document.activeElement instanceof Node &&
                            rootEl.contains(document.activeElement);
                          clearCommentDraft(
                            trayCommentDraftKey(p.view.session_key, item.uid),
                          );
                          setEditingInlineUid(null);
                          setInlineEditFocusToken(0);
                          restoreDiffFocusIfDropped(wasInRoot);
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </form>
                </Show>
              </div>
            );
          }}
        </For>
      </div>
    );
  }

  function renderUnifiedSelectionForm(draft: DiffSelectionDraft) {
    const ws = loadedWorkspace();
    const draftKey = diffCommentDraftKey(draft);
    const { shortLabel } = buildDiffReferenceLabels({
      filePath: draft.filePath,
      side: draft.side,
      startLine: draft.startLine,
      endLine: draft.endLine,
      revLabel: draft.revLabel,
      workspace: ws,
    });
    const isMultiLine = draft.lines.length > 1;
    return (
      <form
        ref={(el) => {
          commentFormEl = el;
          onCleanup(() => {
            if (commentFormEl === el) commentFormEl = undefined;
          });
          scheduleEnsureCommentFormInView(el);
        }}
        class="diff-comment-form"
        data-diff-comment-form
        data-diff-selection-lines={draft.lines.length}
        onSubmit={(ev) => submitReviewSelection(ev, draft, "comment")}
      >
        <Show when={isMultiLine}>
          <span class="diff-range-badge mono" data-diff-range-badge>
            {formatDiffLineRange(draft.side, draft.startLine, draft.endLine)} (
            {draft.lines.length} lines)
          </span>
        </Show>
        <CommentEditor
          class="diff-comment-input"
          dataDiffCommentInput
          ariaLabel={`Line comment for ${shortLabel}`}
          placeholder="Add a comment…"
          value={getDiffDraftNote(draftKey)}
          onInput={(val) => setDiffDraftNote(draftKey, val)}
          onSubmit={() => submitReviewSelection(null, draft, "comment")}
          onCancel={() => cancelSelectionDraft(draft)}
          focusToken={draftFocusToken()}
          onAutoFocused={(tok) => {
            if (draftFocusToken() === tok) setDraftFocusToken(0);
          }}
        />
        <div class="diff-comment-form-actions">
          <button type="submit" class="primary">
            Add to prompt
          </button>
          <button
            type="button"
            data-diff-quote-btn
            onClick={(ev) => submitReviewSelection(ev, draft, "quote")}
          >
            Quote
          </button>
          <button
            type="button"
            onClick={() => cancelSelectionDraft(draft)}
          >
            Cancel
          </button>
        </div>
      </form>
    );
  }

  function lineMeta(
    filePath: string,
    revLabel: string,
    side: "old" | "new" | "ctx",
    lineNum: number | null,
  ) {
    return buildDiffReferenceLabels({
      filePath,
      revLabel,
      side,
      startLine: lineNum,
      endLine: lineNum,
      workspace: loadedWorkspace(),
    });
  }

  function renderSplitCell(
    col: "left" | "right",
    line: DisplayDiffLine | null,
    lineIdx: number,
    allLines: DisplayDiffLine[],
    spans: RenderedSpan[],
    filePath: string,
    blockId: string,
    revLabel: string,
    allowCurrentMark: boolean,
  ) {
    const side: "old" | "new" = col === "left" ? "old" : "new";
    const lineNum =
      col === "left" ? (line?.old_line ?? null) : (line?.new_line ?? null);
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
    const selected = () =>
      line != null &&
      lineIdx >= 0 &&
      isLineInActiveRange(filePath, blockId, lineIdx, line, lineNum, col);
    const lineMatches = () => {
      if (line == null || lineIdx < 0) return undefined;
      const all = findMatchesByBlockLine().get(`${blockId}\0${lineIdx}`);
      if (!all || all.length === 0) return undefined;
      const filtered = all.filter((m) => m.side === undefined || m.side === side);
      return filtered.length > 0 ? filtered : undefined;
    };
    return (
      <div
        class={`diff-split-cell ${col} ${cls}`}
        classList={{ "diff-line-selected": selected() }}
        data-origin={meta?.origin}
        data-diff-side={line ? side : undefined}
        data-diff-line={line ? (lineNum ?? "") : undefined}
        data-diff-selected={selected() ? "true" : undefined}
        onPointerEnter={() => {
          if (line && lineIdx >= 0) extendLineDrag(filePath, blockId, lineIdx, col);
        }}
      >
        <Show when={line}>
          {(ln) => (
            <>
              <button
                type="button"
                class="diff-comment-btn"
                tabIndex={-1}
                data-diff-comment-btn
                disabled={isStale()}
                title={`Comment or drag to select lines (${meta!.shortLabel})`}
                aria-label={`Comment on ${meta!.shortLabel}`}
                onPointerDown={(ev) => {
                  if (lineIdx >= 0) {
                    startLineDrag(
                      ev,
                      filePath,
                      blockId,
                      revLabel,
                      side,
                      allLines,
                      lineIdx,
                      col,
                    );
                  }
                }}
                onClick={(ev) => {
                  ev.stopPropagation();
                  if (Date.now() - lastPointerFinalizeMs < 80) return;
                  if (lineIdx >= 0) {
                    const draft = buildSelectionDraftFromRange(
                      filePath,
                      revLabel,
                      side,
                      allLines,
                      lineIdx,
                      lineIdx,
                      col,
                    );
                    if (draft) openSelectionDraft(draft, true);
                  }
                }}
              >
                +
              </button>
              <span
                class="ln"
                onPointerDown={(ev) => {
                  if (lineIdx >= 0) {
                    startLineDrag(
                      ev,
                      filePath,
                      blockId,
                      revLabel,
                      side,
                      allLines,
                      lineIdx,
                      col,
                    );
                  }
                }}
              >
                {lineNum ?? ""}
              </span>
              <span class="sign">{sign}</span>
              <span class="diff-text">
                <span class="diff-text-inner">
                  {renderHighlightedLine(
                    spans,
                    col === "left" && ln().oldText !== undefined
                      ? ln().oldText!
                      : ln().text,
                    showWhitespace(),
                    lineMatches(),
                    findIdx(),
                    allowCurrentMark,
                  )}
                </span>
              </span>
            </>
          )}
        </Show>
      </div>
    );
  }

  function renderDiffLines(
    lines: () => DisplayDiffLine[],
    filePath: string,
    blockId: string,
    revLabel: string,
  ) {
    let blockEl: HTMLDivElement | undefined;

    const highlighted = createMemo(() => {
      langVersion();
      const list = lines();
      const lang = getCachedDiffLanguage(filePath);
      const syntax = highlightLines(
        list.map((l) => l.text),
        lang,
      );
      const wordMap = showWordDiffs() ? computeLineWordDiffs(list) : null;
      return list.map((l, idx): RenderedSpan[] => {
        const syn = syntax[idx] ?? [];
        if (wordMap && (l.kind === "add" || l.kind === "del")) {
          const wSpans = wordMap.get(idx) ?? null;
          return mergeSyntaxAndWordSpans(syn, wSpans, l.kind);
        }
        return syn.map((s) => ({ text: s.text, cls: s.cls }));
      });
    });

    const highlightedOld = createMemo(() => {
      langVersion();
      const list = lines();
      const oldIndices: number[] = [];
      const oldTexts: string[] = [];
      for (let i = 0; i < list.length; i += 1) {
        const ot = list[i]!.oldText;
        if (ot !== undefined) {
          oldIndices.push(i);
          oldTexts.push(ot);
        }
      }
      if (oldIndices.length === 0) return null;
      const lang = getCachedDiffLanguage(filePath);
      const syntax = highlightLines(oldTexts, lang);
      const map = new Map<number, RenderedSpan[]>();
      for (let j = 0; j < oldIndices.length; j += 1) {
        map.set(
          oldIndices[j]!,
          (syntax[j] ?? []).map((s) => ({ text: s.text, cls: s.cls })),
        );
      }
      return map;
    });

    const unifiedRows = createMemo(() =>
      lines().map((line, idx) => ({ line, idx })),
    );

    const splitRows = createMemo(() => buildSplitRows(lines()));

    const virtualWindow = createMemo(
      () => {
        const total =
          effectiveMode() === "split"
            ? splitRows().length
            : unifiedRows().length;
        if (total <= VIRTUALIZE_ROW_THRESHOLD || wrapLines()) {
          return {
            virtualized: false,
            start: 0,
            end: total,
            padTop: 0,
            padBottom: 0,
          };
        }
        const st = scrollTop();
        const vh = scrollerHeight();
        const blockTop = blockEl ? blockEl.offsetTop : 0;
        const relTop = Math.max(0, st - blockTop);
        const visibleStart = Math.floor(relTop / ESTIMATED_ROW_HEIGHT_PX);
        const visibleCount = Math.ceil(vh / ESTIMATED_ROW_HEIGHT_PX) + 1;
        const start = Math.max(0, visibleStart - VIRTUALIZE_OVERSCAN);
        const end = Math.min(
          total,
          visibleStart + visibleCount + VIRTUALIZE_OVERSCAN,
        );
        return {
          virtualized: true,
          start,
          end,
          padTop: start * ESTIMATED_ROW_HEIGHT_PX,
          padBottom: Math.max(0, (total - end) * ESTIMATED_ROW_HEIGHT_PX),
        };
      },
      undefined,
      {
        equals: (a, b) =>
          a.virtualized === b.virtualized &&
          a.start === b.start &&
          a.end === b.end &&
          a.padTop === b.padTop &&
          a.padBottom === b.padBottom,
      },
    );

    const unifiedSlice = createMemo(() => {
      const rows = unifiedRows();
      const win = virtualWindow();
      return rows.slice(win.start, win.end);
    });

    const splitSlice = createMemo(() => {
      const rows = splitRows();
      const win = virtualWindow();
      return rows.slice(win.start, win.end);
    });

    let splitTableEl: HTMLDivElement | undefined;
    let leftScrollerEl: HTMLDivElement | undefined;
    let rightScrollerEl: HTMLDivElement | undefined;
    const [leftOverflow, setLeftOverflow] = createSignal(0);
    const [rightOverflow, setRightOverflow] = createSignal(0);

    const syncSplitScrollVar = (side: "left" | "right", px: number) => {
      if (!splitTableEl) return;
      splitTableEl.style.setProperty(
        side === "left" ? "--diff-split-scroll-left" : "--diff-split-scroll-right",
        `${Math.max(0, px)}px`,
      );
    };

    const measureSplitOverflow = () => {
      if (!splitTableEl || effectiveMode() !== "split" || wrapLines()) {
        setLeftOverflow(0);
        setRightOverflow(0);
        syncSplitScrollVar("left", 0);
        syncSplitScrollVar("right", 0);
        return;
      }
      let maxLeft = 0;
      let maxRight = 0;
      const leftTexts = splitTableEl.querySelectorAll<HTMLElement>(
        ".diff-split-cell.left .diff-text",
      );
      for (const el of leftTexts) {
        const inner = el.firstElementChild as HTMLElement | null;
        const contentW = inner ? inner.scrollWidth : el.scrollWidth;
        const over = Math.ceil(contentW - el.clientWidth);
        if (over > maxLeft) maxLeft = over;
      }
      const rightTexts = splitTableEl.querySelectorAll<HTMLElement>(
        ".diff-split-cell.right .diff-text",
      );
      for (const el of rightTexts) {
        const inner = el.firstElementChild as HTMLElement | null;
        const contentW = inner ? inner.scrollWidth : el.scrollWidth;
        const over = Math.ceil(contentW - el.clientWidth);
        if (over > maxRight) maxRight = over;
      }
      setLeftOverflow(maxLeft);
      setRightOverflow(maxRight);
      if (leftScrollerEl) {
        const clamped = Math.min(leftScrollerEl.scrollLeft, maxLeft);
        if (leftScrollerEl.scrollLeft !== clamped) {
          leftScrollerEl.scrollLeft = clamped;
        }
        syncSplitScrollVar("left", clamped);
      } else if (maxLeft === 0) {
        syncSplitScrollVar("left", 0);
      }
      if (rightScrollerEl) {
        const clamped = Math.min(rightScrollerEl.scrollLeft, maxRight);
        if (rightScrollerEl.scrollLeft !== clamped) {
          rightScrollerEl.scrollLeft = clamped;
        }
        syncSplitScrollVar("right", clamped);
      } else if (maxRight === 0) {
        syncSplitScrollVar("right", 0);
      }
    };

    createEffect(() => {
      const isSplit = effectiveMode() === "split";
      const wrapped = wrapLines();
      splitSlice();
      viewerWidth();
      showWhitespace();
      if (!isSplit || wrapped) {
        setLeftOverflow(0);
        setRightOverflow(0);
        syncSplitScrollVar("left", 0);
        syncSplitScrollVar("right", 0);
        return;
      }
      const raf = requestAnimationFrame(measureSplitOverflow);
      onCleanup(() => cancelAnimationFrame(raf));
    });

    const onSplitWheel = (ev: WheelEvent) => {
      if (wrapLines() || ev.deltaX === 0) return;
      const target = ev.target instanceof Element ? ev.target : null;
      const cell = target?.closest<HTMLElement>(".diff-split-cell");
      if (!cell) return;
      const isLeft = cell.classList.contains("left");
      const scroller = isLeft ? leftScrollerEl : rightScrollerEl;
      const maxOver = isLeft ? leftOverflow() : rightOverflow();
      if (!scroller || maxOver <= 0) return;
      const prev = scroller.scrollLeft;
      const next = Math.max(0, Math.min(maxOver, prev + ev.deltaX));
      if (next !== prev) {
        ev.preventDefault();
        scroller.scrollLeft = next;
        syncSplitScrollVar(isLeft ? "left" : "right", next);
      }
    };

    return (
      <div
        ref={blockEl}
        class="diff-lines-block"
        data-diff-block-id={blockId}
        data-diff-virtualized={virtualWindow().virtualized ? "true" : undefined}
      >
        <Show when={virtualWindow().padTop > 0}>
          <div style={{ height: `${virtualWindow().padTop}px` }} aria-hidden="true" />
        </Show>
        <Show
          when={effectiveMode() === "split"}
          fallback={
            <For each={unifiedSlice()}>
              {(entry) => {
                const l = entry.line;
                const lineClass = l.kind === "context" ? "ctx" : l.kind;
                const side: "old" | "new" | "ctx" =
                  l.wsCollapsed ??
                  (l.kind === "del" ? "old" : l.kind === "add" ? "new" : "ctx");
                const lineNum =
                  side === "old" ? l.old_line : (l.new_line ?? l.old_line);
                const { origin, shortLabel } = lineMeta(
                  filePath,
                  revLabel,
                  side,
                  lineNum,
                );
                const keySide: "old" | "new" =
                  side === "old" ? "old" : l.new_line != null ? "new" : "old";
                const lineKey = commentLineKey(filePath, keySide, lineNum);
                const altOldKey =
                  l.kind === "context" && l.old_line != null
                    ? commentLineKey(filePath, "old", l.old_line)
                    : null;
                const activeDraft = () => {
                  const a = selectionDraft();
                  if (!a) return null;
                  if (
                    a.sessionKey !== p.view.session_key ||
                    (a.workspace ?? null) !== loadedWorkspace() ||
                    a.revLabel !== revLabel
                  ) {
                    return null;
                  }
                  if (
                    a.key === lineKey ||
                    (altOldKey !== null && a.key === altOldKey)
                  ) {
                    return a;
                  }
                  return null;
                };
                const lineComments = () => {
                  const map = inlineCommentsByLineKey();
                  const primary = map.get(lineKey);
                  const alt =
                    altOldKey && altOldKey !== lineKey
                      ? map.get(altOldKey)
                      : undefined;
                  if (!primary && !alt) return [];
                  if (!alt) return primary!;
                  if (!primary) return alt;
                  const seen = new Set(primary.map((c) => c.uid));
                  return [...primary, ...alt.filter((c) => !seen.has(c.uid))];
                };
                const selected = () =>
                  isLineInActiveRange(filePath, blockId, entry.idx, l, lineNum);
                const spans = () => highlighted()[entry.idx] ?? [];
                const lineMatches = () =>
                  findMatchesByBlockLine().get(`${blockId}\0${entry.idx}`);
                return (
                  <>
                    <div
                      class={`diff-line ${lineClass}`}
                      classList={{ "diff-line-selected": selected() }}
                      data-origin={origin}
                      data-diff-side={side}
                      data-diff-line={lineNum ?? ""}
                      data-diff-selected={selected() ? "true" : undefined}
                      onPointerEnter={() => extendLineDrag(filePath, blockId, entry.idx)}
                    >
                      <button
                        type="button"
                        class="diff-comment-btn"
                        tabIndex={-1}
                        data-diff-comment-btn
                        disabled={isStale()}
                        title={`Comment or drag to select lines (${shortLabel})`}
                        aria-label={`Comment on ${shortLabel}`}
                        onPointerDown={(ev) =>
                          startLineDrag(
                            ev,
                            filePath,
                            blockId,
                            revLabel,
                            side,
                            lines(),
                            entry.idx,
                          )
                        }
                        onClick={(ev) => {
                          ev.stopPropagation();
                          if (Date.now() - lastPointerFinalizeMs < 80) return;
                          const draft = buildSelectionDraftFromRange(
                            filePath,
                            revLabel,
                            side,
                            lines(),
                            entry.idx,
                            entry.idx,
                          );
                          if (draft) openSelectionDraft(draft, true);
                        }}
                      >
                        +
                      </button>
                      <span
                        class="ln ln-old"
                        data-diff-old-line={l.old_line ?? ""}
                        onPointerDown={(ev) =>
                          startLineDrag(
                            ev,
                            filePath,
                            blockId,
                            revLabel,
                            side,
                            lines(),
                            entry.idx,
                          )
                        }
                      >
                        {l.old_line ?? ""}
                      </span>
                      <span
                        class="ln ln-new"
                        data-diff-new-line={l.new_line ?? ""}
                        onPointerDown={(ev) =>
                          startLineDrag(
                            ev,
                            filePath,
                            blockId,
                            revLabel,
                            side,
                            lines(),
                            entry.idx,
                          )
                        }
                      >
                        {l.new_line ?? ""}
                      </span>
                      <span class="sign">
                        {l.kind === "add" ? "+" : l.kind === "del" ? "-" : " "}
                      </span>
                      <span class="diff-text">
                        {renderHighlightedLine(
                          spans(),
                          l.text,
                          showWhitespace(),
                          lineMatches(),
                          findIdx(),
                          true,
                        )}
                      </span>
                    </div>
                    <Show when={lineComments().length > 0}>
                      {renderInlineComments(lineComments())}
                    </Show>
                    <Show when={activeDraft()} keyed>
                      {(draft) => renderUnifiedSelectionForm(draft)}
                    </Show>
                  </>
                );
              }}
            </For>
          }
        >
          <div
            ref={(el) => {
              splitTableEl = el;
              let ro: ResizeObserver | undefined;
              if (typeof ResizeObserver !== "undefined") {
                ro = new ResizeObserver(() => measureSplitOverflow());
                ro.observe(el);
              }
              onCleanup(() => {
                ro?.disconnect();
                if (splitTableEl === el) splitTableEl = undefined;
              });
            }}
            class="diff-split-table"
            data-diff-split-table
            onWheel={onSplitWheel}
          >
            <For each={splitSlice()}>
              {(row) => {
                const leftKey = row.left
                  ? commentLineKey(filePath, "old", row.left.old_line)
                  : "";
                const rightKey = row.right
                  ? commentLineKey(filePath, "new", row.right.new_line)
                  : "";
                const rowComments = () => {
                  const map = inlineCommentsByLineKey();
                  const leftList = leftKey ? map.get(leftKey) : undefined;
                  const rightList = rightKey ? map.get(rightKey) : undefined;
                  if (!leftList && !rightList) return [];
                  if (!rightList) return leftList!;
                  if (!leftList) return rightList;
                  const seen = new Set(leftList.map((c) => c.uid));
                  return [
                    ...leftList,
                    ...rightList.filter((c) => !seen.has(c.uid)),
                  ];
                };
                const activeDraft = () => {
                  const a = selectionDraft();
                  if (!a) return null;
                  if (
                    a.sessionKey !== p.view.session_key ||
                    (a.workspace ?? null) !== loadedWorkspace() ||
                    a.revLabel !== revLabel
                  ) {
                    return null;
                  }
                  if (
                    (row.left && a.key === leftKey) ||
                    (row.right && a.key === rightKey)
                  ) {
                    return a;
                  }
                  return null;
                };
                const leftSpans = () => {
                  if (row.leftIdx < 0) return [];
                  const oldMap = highlightedOld();
                  if (oldMap && row.left?.oldText !== undefined) {
                    return oldMap.get(row.leftIdx) ?? [];
                  }
                  return highlighted()[row.leftIdx] ?? [];
                };
                const rightSpans = () =>
                  row.rightIdx >= 0 ? (highlighted()[row.rightIdx] ?? []) : [];
                return (
                  <>
                    <div class="diff-split-row" data-diff-split-row>
                      {renderSplitCell(
                        "left",
                        row.left,
                        row.leftIdx,
                        lines(),
                        leftSpans(),
                        filePath,
                        blockId,
                        revLabel,
                        row.right == null ||
                          row.rightIdx !== row.leftIdx ||
                          (row.left?.oldText !== undefined &&
                            row.left.oldText !== row.left.text),
                      )}
                      {renderSplitCell(
                        "right",
                        row.right,
                        row.rightIdx,
                        lines(),
                        rightSpans(),
                        filePath,
                        blockId,
                        revLabel,
                        true,
                      )}
                    </div>
                    <Show when={rowComments().length > 0}>
                      {renderInlineComments(rowComments())}
                    </Show>
                    <Show when={activeDraft()} keyed>
                      {(draft) => renderUnifiedSelectionForm(draft)}
                    </Show>
                  </>
                );
              }}
            </For>
            <Show
              when={!wrapLines() && (leftOverflow() > 0 || rightOverflow() > 0)}
            >
              <div class="diff-split-scrollers" data-diff-split-scrollers>
                <div
                  ref={(el) => {
                    leftScrollerEl = el;
                    onCleanup(() => {
                      if (leftScrollerEl === el) leftScrollerEl = undefined;
                    });
                  }}
                  class="diff-split-scroller left"
                  data-diff-split-scroller="left"
                  onScroll={(ev) =>
                    syncSplitScrollVar("left", ev.currentTarget.scrollLeft)
                  }
                >
                  <div
                    class="diff-split-scroller-spacer"
                    style={{
                      width:
                        leftOverflow() > 0
                          ? `calc(100% + ${leftOverflow()}px)`
                          : "100%",
                    }}
                  />
                </div>
                <div
                  ref={(el) => {
                    rightScrollerEl = el;
                    onCleanup(() => {
                      if (rightScrollerEl === el) rightScrollerEl = undefined;
                    });
                  }}
                  class="diff-split-scroller right"
                  data-diff-split-scroller="right"
                  onScroll={(ev) =>
                    syncSplitScrollVar("right", ev.currentTarget.scrollLeft)
                  }
                >
                  <div
                    class="diff-split-scroller-spacer"
                    style={{
                      width:
                        rightOverflow() > 0
                          ? `calc(100% + ${rightOverflow()}px)`
                          : "100%",
                    }}
                  />
                </div>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={virtualWindow().padBottom > 0}>
          <div
            style={{ height: `${virtualWindow().padBottom}px` }}
            aria-hidden="true"
          />
        </Show>
      </div>
    );
  }

  function renderTreeNodes(nodes: DiffTreeNode[], depth: number) {
    return (
      <For each={nodes}>
        {(node) => {
          if (node.kind === "dir") {
            const dirKey = `dir:${node.id}`;
            const isDirClosed = () => effectiveCollapsedDirs().has(node.id);
            const isRoving = () => rovingTreeKey() === dirKey;
            return (
              <div class="diff-tree-dir" data-diff-tree-dir={node.id}>
                <button
                  ref={(el) => {
                    treeItemBtnEls.set(dirKey, el);
                    onCleanup(() => {
                      if (treeItemBtnEls.get(dirKey) === el) {
                        treeItemBtnEls.delete(dirKey);
                      }
                    });
                  }}
                  type="button"
                  role="treeitem"
                  aria-level={depth + 1}
                  aria-expanded={!isDirClosed()}
                  aria-selected={isRoving()}
                  tabIndex={isRoving() ? 0 : -1}
                  class="diff-tree-dir-btn"
                  style={{ "padding-left": `${6 + depth * 12}px` }}
                  onFocus={() => setFocusedTreeKey(dirKey)}
                  onClick={() => {
                    setFocusedTreeKey(dirKey);
                    toggleDirCollapsed(node.id);
                  }}
                  title={node.id}
                >
                  <span class="diff-tree-chevron">
                    <Show when={isDirClosed()} fallback={<ChevronDown />}>
                      <ChevronRight />
                    </Show>
                  </span>
                  <span class="diff-tree-folder-icon">
                    <Show when={isDirClosed()} fallback={<FolderOpen />}>
                      <Folder />
                    </Show>
                  </span>
                  <span class="diff-tree-dir-name mono truncate">
                    {node.name}
                  </span>
                  <span class="diff-tree-dir-count muted">
                    {node.fileCount}
                  </span>
                </button>
                <Show when={!isDirClosed()}>
                  <div class="diff-tree-children" role="group">
                    {renderTreeNodes(node.children, depth + 1)}
                  </div>
                </Show>
              </div>
            );
          }

          const f = node.file;
          const fileKey = `file:${f.path}`;
          const meta = statusMeta(f.status);
          const counts = () => displayCountsForFile(f);
          const label = displayFilePath(f);
          const comments = () => commentCountsByFile().get(f.path) ?? 0;
          const viewed = () => isFileViewed(f.path);
          const isRoving = () => rovingTreeKey() === fileKey;
          return (
            <div
              ref={(el) => {
                treeFileRowEls.set(f.path, el);
                onCleanup(() => {
                  if (treeFileRowEls.get(f.path) === el) {
                    treeFileRowEls.delete(f.path);
                  }
                });
              }}
              class="diff-file-list-item"
              classList={{
                active: activeFilePath() === f.path,
                collapsed: isFileCollapsed(f.path),
                viewed: viewed(),
              }}
              style={{ "padding-left": `${6 + depth * 12}px` }}
              data-diff-file-item={f.path}
              data-viewed={viewed() ? "true" : "false"}
              title={`${meta.label}: ${label}`}
            >
              <button
                ref={(el) => {
                  treeItemBtnEls.set(fileKey, el);
                  onCleanup(() => {
                    if (treeItemBtnEls.get(fileKey) === el) {
                      treeItemBtnEls.delete(fileKey);
                    }
                  });
                }}
                type="button"
                role="treeitem"
                aria-level={depth + 1}
                aria-selected={activeFilePath() === f.path || isRoving()}
                tabIndex={isRoving() ? 0 : -1}
                class="diff-file-item-btn"
                onFocus={() => setFocusedTreeKey(fileKey)}
                onClick={() => {
                  setFocusedTreeKey(fileKey);
                  jumpToFile(f.path);
                }}
              >
                <span
                  class={`diff-status ${meta.cls}`}
                  data-diff-status={meta.cls}
                  aria-label={meta.label}
                >
                  {meta.code}
                </span>
                <span class="diff-file-item-path mono truncate">
                  {node.name}
                </span>
                <Show when={comments() > 0}>
                  <span
                    class="diff-file-comment-badge mono"
                    data-diff-file-comments={comments()}
                    title={`${comments()} ${comments() === 1 ? "comment" : "comments"}`}
                  >
                    <MessageSquare />
                    {comments()}
                  </span>
                </Show>
                <Show
                  when={f.is_binary}
                  fallback={
                    <span class="diff-counts mono">
                      <span class="diff-add">+{counts().additions}</span>{" "}
                      <span class="diff-del">−{counts().deletions}</span>
                    </span>
                  }
                >
                  <span class="diff-binary-badge mono" data-diff-binary-badge>
                    Binary
                  </span>
                </Show>
              </button>
            </div>
          );
        }}
      </For>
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
    batch(() => {
      setSelectedCommitId(null);
      setRangeCommits([]);
      setRangeBaseSpec(null);
      edit(found.revText);
      apply({ ...found.spec });
    });
  }

  function selectWorkspace(
    next: string,
    opts?: { fromPendingJump?: boolean },
  ) {
    if (!opts?.fromPendingJump && pendingJumpRef()) {
      setPendingJumpRef(null);
      setJumpNotice(null);
    }
    if (next === workspace()) return;
    const baseSpec = rangeBaseSpec();
    const hadSelectedCommit = selectedCommitId() !== null;
    batch(() => {
      setWorkspace(next);
      setSelectedCommitId(null);
      setRangeCommits([]);
      setRangeBaseSpec(null);
      if (hadSelectedCommit && baseSpec) {
        apply({ ...baseSpec });
      }
      clearFilter();
    });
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
      batch(() => {
        setSelectedCommitId(null);
        setRangeCommits([]);
        setRangeBaseSpec(null);
        apply(rangeSpec);
      });
      return;
    }
    const resolved = resolveRevsetInputSpec(revision());
    if (!resolved) return;
    batch(() => {
      setSelectedCommitId(null);
      setRangeCommits([]);
      setRangeBaseSpec(null);
      setPreset(resolved.preset);
      apply(resolved.spec);
    });
  }

  return (
    <div
      class="diff-viewer"
      classList={{
        "is-resizing-sidebar": resizingSidebar(),
        "is-stacked-sidebar": isStackedSidebar(),
      }}
      ref={rootEl}
      tabindex="-1"
      data-diff-viewer
      data-diff-preferred-mode={preferredMode()}
      data-diff-effective-mode={effectiveMode()}
      data-diff-narrow-fallback={narrowFallback() ? "true" : "false"}
      data-diff-wrap={wrapLines() ? "true" : "false"}
      data-diff-whitespace={showWhitespace() ? "true" : "false"}
      data-diff-ignore-whitespace={ignoreWhitespace() ? "true" : "false"}
      data-diff-word-diffs={showWordDiffs() ? "true" : "false"}
      data-diff-sidebar-open={sidebarOpen() ? "true" : "false"}
      data-diff-loading={isStale() ? "true" : "false"}
      data-diff-loaded-workspace={loadedWorkspace() ?? ""}
      data-diff-rev-label={diffDoc()?.spec_label ?? ""}
      data-diff-from-commit={diffDoc()?.resolved_from_commit ?? ""}
      data-diff-to-commit={diffDoc()?.resolved_to_commit ?? ""}
      style={{ "--diff-sidebar-width": `${sidebarWidth()}px` }}
    >
      <div class="diff-top-chrome">
        <Show when={jumpNotice()}>
          {(msg) => (
            <div
              class="diff-jump-notice"
              data-diff-jump-notice
              role="status"
            >
              <span>{msg()}</span>
              <button
                type="button"
                class="icon-btn"
                aria-label="Dismiss notice"
                onClick={() => setJumpNotice(null)}
              >
                <X />
              </button>
            </div>
          )}
        </Show>
        <form
          class="diff-compare-bar diff-rev-form"
          data-diff-compare-bar
          onSubmit={submit}
        >
          <Select<DiffPresetId>
            class="diff-preset-select"
            size="sm"
            ariaLabel="Comparison preset"
            attrs={{ "data-diff-preset": "" }}
            value={preset()}
            options={[
              ...DIFF_PRESETS.map(
                (item): SelectOption<DiffPresetId> => ({
                  value: item.id,
                  label: item.label,
                }),
              ),
              {
                value: "custom",
                label: "Revision or range…",
                separatorBefore: true,
              },
              {
                value: "custom_range",
                label: "Custom endpoints (--from / --to)…",
              },
            ]}
            onChange={(val) => selectPreset(val)}
          />
          <Show when={workspaces().length > 0 || workspace() !== ""}>
            <Select
              class="diff-workspace-select"
              size="sm"
              ariaLabel="Workspace"
              attrs={{ "data-diff-workspace": "" }}
              value={workspace()}
              onOpen={() => void refreshWorkspaces()}
              options={[
                { value: "", label: "Repo root" },
                ...workspaces().map((ws) => ({
                  value: ws,
                  label: workspaceLabel(ws),
                })),
                ...(workspace() !== "" && !workspaces().includes(workspace())
                  ? [
                      {
                        value: workspace(),
                        label: workspaceLabel(workspace()),
                      },
                    ]
                  : []),
              ]}
              onChange={(val) => selectWorkspace(val)}
            />
          </Show>
          <Show when={evidence.status() === "error"}>
            <button type="button" class="muted" data-evidence-error onClick={evidence.retry}>
              Agent edits failed to refresh · Retry
            </button>
          </Show>
          <Show when={turnSummary().allFiles.length > 0}>
            <Select<TurnDiffScope>
              class="diff-turn-select"
              size="sm"
              ariaLabel="Agent turn edits filter"
              attrs={{ "data-diff-turn-filter": "" }}
              value={turnScope()}
              options={turnScopeOptions()}
              onChange={(val) => selectTurnScope(val)}
            />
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

        <Show when={workspaceDiscoveryError()}>
          {(msg) => (
            <div
              class="diff-filter-banner diff-workspace-error"
              data-diff-workspace-error
              role="alert"
            >
              <span class="diff-filter-label">
                Workspace refresh failed: {msg()}
              </span>
              <button
                type="button"
                class="diff-filter-clear"
                data-diff-workspace-retry
                onClick={() => void refreshWorkspaces()}
              >
                Retry
              </button>
            </div>
          )}
        </Show>

        <Show when={showCommitTabs()}>
          <div
            ref={commitTabsEl}
            class="diff-commit-tabs"
            role="tablist"
            aria-label="Commits in range"
            data-diff-commit-tabs
          >
            {(() => {
              const handleCommitTabKeyDown = (
                ev: KeyboardEvent,
                curIdx: number,
              ) => {
                if (
                  ev.key !== "ArrowLeft" &&
                  ev.key !== "ArrowRight" &&
                  ev.key !== "Home" &&
                  ev.key !== "End"
                ) {
                  return;
                }
                const tabIds: Array<string | null> = [
                  null,
                  ...rangeCommits().map((c) => c.commit_id),
                ];
                if (tabIds.length === 0) return;
                ev.preventDefault();
                ev.stopPropagation();
                const nextIdx =
                  ev.key === "Home"
                    ? 0
                    : ev.key === "End"
                      ? tabIds.length - 1
                      : (curIdx +
                          (ev.key === "ArrowRight" ? 1 : -1) +
                          tabIds.length) %
                        tabIds.length;
                const nextId = tabIds[nextIdx] ?? null;
                selectCommitTab(nextId);
                requestAnimationFrame(() => {
                  const attr = nextId ?? "all";
                  commitTabsEl
                    ?.querySelector<HTMLButtonElement>(
                      `[data-diff-commit-tab="${CSS.escape(attr)}"]`,
                    )
                    ?.focus();
                });
              };
              return (
                <>
                  <button
                    type="button"
                    role="tab"
                    class="diff-commit-tab"
                    classList={{ active: selectedCommitId() === null }}
                    tabIndex={selectedCommitId() === null ? 0 : -1}
                    aria-selected={selectedCommitId() === null}
                    data-diff-commit-tab="all"
                    onClick={() => selectCommitTab(null)}
                    onKeyDown={(ev) => handleCommitTabKeyDown(ev, 0)}
                  >
                    <GitCommitHorizontal />
                    <span>All ({rangeCommits().length})</span>
                  </button>
                  <For each={rangeCommits()}>
                    {(c, idx) => {
                      const isActive = () => selectedCommitId() === c.commit_id;
                      const title = [
                        c.change_id
                          ? `${c.change_id} (${c.short_id})`
                          : c.short_id,
                        c.author ? `by ${c.author}` : "",
                        c.subject || "(no description)",
                        c.body ?? "",
                      ]
                        .filter(Boolean)
                        .join("\n");
                      return (
                        <button
                          type="button"
                          role="tab"
                          class="diff-commit-tab"
                          classList={{ active: isActive() }}
                          tabIndex={isActive() ? 0 : -1}
                          aria-selected={isActive()}
                          data-diff-commit-tab={c.commit_id}
                          title={title}
                          onClick={() => selectCommitTab(c.commit_id)}
                          onKeyDown={(ev) =>
                            handleCommitTabKeyDown(ev, idx() + 1)
                          }
                        >
                          <Show when={c.change_id}>
                            {(cid) => (
                              <span class="diff-commit-change mono">
                                {cid()}
                              </span>
                            )}
                          </Show>
                          <span class="diff-commit-hash mono muted">
                            {c.short_id}
                          </span>
                          <span class="diff-commit-subject truncate">
                            {c.subject || "(no description)"}
                          </span>
                        </button>
                      );
                    }}
                  </For>
                </>
              );
            })()}
          </div>
        </Show>

        <Show when={activeCommit()}>
          {(c) => (
            <div class="diff-commit-detail" data-diff-commit-detail>
              <div class="diff-commit-detail-head">
                <Show when={c().change_id}>
                  {(cid) => (
                    <span class="diff-commit-change mono">{cid()}</span>
                  )}
                </Show>
                <span class="diff-commit-hash mono muted">{c().short_id}</span>
                <Show when={c().author}>
                  {(author) => (
                    <span class="diff-commit-author muted">{author()}</span>
                  )}
                </Show>
                <span class="diff-commit-detail-subject">
                  {c().subject || "(no description)"}
                </span>
              </div>
              <Show when={c().body}>
                {(body) => (
                  <pre class="diff-commit-detail-body mono muted">{body()}</pre>
                )}
              </Show>
            </div>
          )}
        </Show>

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

        <Show when={!diffError() && diffDoc()}>
          {(d) => (
            <div
              class="diff-toolbar"
              data-diff-toolbar
              data-diff-snapshot-only={d().snapshot_only ? "true" : "false"}
            >
              <div class="diff-toolbar-meta">
                <Show when={files().length > 0}>
                  <button
                    type="button"
                    class="diff-tool-btn diff-sidebar-toggle-btn"
                    classList={{ active: sidebarOpen() }}
                    data-diff-sidebar-toggle
                    aria-pressed={sidebarOpen()}
                    title="Toggle file tree sidebar (b)"
                    aria-label="Toggle file tree sidebar"
                    onClick={toggleSidebar}
                  >
                    <PanelLeft />
                  </button>
                </Show>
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
                <Show when={d().truncated_reason}>
                  {(reason) => (
                    <span
                      class="diff-doc-truncated"
                      data-diff-doc-truncated
                      role="status"
                    >
                      {reason()}
                    </span>
                  )}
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
                    class="diff-hunk-nav"
                    role="group"
                    aria-label="Hunk navigation"
                  >
                    <button
                      type="button"
                      class="diff-tool-btn"
                      data-diff-prev-hunk
                      disabled={hunks().length === 0}
                      title="Previous hunk (k / p)"
                      aria-label="Previous hunk"
                      onClick={() => jumpToHunk(-1)}
                    >
                      <ChevronUp />
                      <span>Prev</span>
                    </button>
                    <span
                      class="diff-hunk-counter mono muted"
                      data-diff-hunk-counter
                    >
                      {activeHunkIndex() >= 0
                        ? `${activeHunkIndex() + 1}/${hunks().length}`
                        : `${hunks().length} ${hunks().length === 1 ? "hunk" : "hunks"}`}
                    </span>
                    <button
                      type="button"
                      class="diff-tool-btn"
                      data-diff-next-hunk
                      disabled={hunks().length === 0}
                      title="Next hunk (j / n)"
                      aria-label="Next hunk"
                      onClick={() => jumpToHunk(1)}
                    >
                      <span>Next</span>
                      <ChevronDown />
                    </button>
                  </div>
                  <Show when={sessionRefs().length > 0}>
                    <button
                      type="button"
                      class="diff-tool-btn"
                      classList={{ active: reviewTrayOpen() }}
                      data-diff-review-tray-toggle
                      aria-pressed={reviewTrayOpen()}
                      title="Toggle review comments tray"
                      onClick={() => setReviewTrayOpen((v) => !v)}
                    >
                      <MessageSquare />
                      <span>Review</span>
                      <span class="diff-review-count mono">
                        {sessionRefs().length}
                      </span>
                    </button>
                  </Show>
                  <div class="diff-options-wrap" ref={optionsWrapEl}>
                    <button
                      ref={optionsBtnEl}
                      type="button"
                      class="diff-tool-btn diff-options-btn"
                      classList={{ active: optionsOpen() }}
                      data-diff-options-btn
                      aria-label="Changes options"
                      aria-haspopup="menu"
                      aria-expanded={optionsOpen()}
                      title="Diff display and review options"
                      onClick={() => setOptionsOpen((v) => !v)}
                      onKeyDown={(e) => {
                        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                          e.preventDefault();
                          e.stopPropagation();
                          const target = e.key === "ArrowDown" ? "first" : "last";
                          if (!optionsOpen()) {
                            setOptionsOpen(true);
                            requestAnimationFrame(() => focusOptionsMenuItem(target));
                          } else {
                            focusOptionsMenuItem(target);
                          }
                        } else if (optionsOpen() && (e.key === "Home" || e.key === "End")) {
                          e.preventDefault();
                          e.stopPropagation();
                          focusOptionsMenuItem(e.key === "Home" ? "first" : "last");
                        }
                      }}
                    >
                      <SlidersHorizontal />
                      <span class="diff-options-btn-label">Changes options</span>
                    </button>
                    <Show when={optionsOpen()}>
                      <Portal mount={optionsMenuMount()}>
                        <div
                          ref={optionsMenuEl}
                          class="diff-options-menu"
                          role="menu"
                          aria-label="Changes options"
                          data-diff-options-menu
                          style={{
                            top: `${optionsMenuPos().top}px`,
                            left: `${optionsMenuPos().left}px`,
                            "max-height": `${optionsMenuPos().maxHeight}px`,
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "ArrowDown") {
                              e.preventDefault();
                              e.stopPropagation();
                              focusOptionsMenuItem("next");
                            } else if (e.key === "ArrowUp") {
                              e.preventDefault();
                              e.stopPropagation();
                              focusOptionsMenuItem("prev");
                            } else if (e.key === "Home") {
                              e.preventDefault();
                              e.stopPropagation();
                              focusOptionsMenuItem("first");
                            } else if (e.key === "End") {
                              e.preventDefault();
                              e.stopPropagation();
                              focusOptionsMenuItem("last");
                            } else if (e.key === "Escape" || e.key === "Tab") {
                              e.preventDefault();
                              e.stopPropagation();
                              setOptionsOpen(false);
                              optionsBtnEl?.focus();
                            }
                          }}
                        >
                        <div class="diff-options-section">
                          <span class="diff-options-label">Layout</span>
                          <div
                            class="diff-mode-toggle"
                            role="group"
                            aria-label="Diff layout"
                            data-diff-mode-toggle
                          >
                            <button
                              type="button"
                              class="diff-mode-btn"
                              classList={{ active: preferredMode() === "auto" }}
                              data-diff-mode-btn="auto"
                              aria-pressed={preferredMode() === "auto"}
                              title="Auto-switch between Unified and Split at 800px"
                              onClick={() => selectMode("auto")}
                            >
                              Auto
                            </button>
                            <button
                              type="button"
                              class="diff-mode-btn"
                              classList={{
                                active: preferredMode() === "unified",
                              }}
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
                        </div>
                        <div class="diff-options-sep" role="separator" />
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          class="diff-options-item"
                          data-diff-wrap-toggle
                          aria-checked={wrapLines()}
                          title="Toggle line wrap (w)"
                          onClick={toggleWrap}
                        >
                          <span class="diff-options-item-main">
                            <WrapText />
                            <span>Wrap</span>
                          </span>
                          <span class="diff-options-check" aria-hidden="true">
                            <Show when={wrapLines()}>
                              <Check />
                            </Show>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          class="diff-options-item"
                          data-diff-whitespace-toggle
                          aria-checked={showWhitespace()}
                          title="Show whitespace characters"
                          onClick={toggleWhitespace}
                        >
                          <span class="diff-options-item-main">
                            <span>Show whitespace</span>
                          </span>
                          <span class="diff-options-check" aria-hidden="true">
                            <Show when={showWhitespace()}>
                              <Check />
                            </Show>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          class="diff-options-item"
                          data-diff-ignore-whitespace-toggle
                          aria-checked={ignoreWhitespace()}
                          title="Hide whitespace-only changes (read-only)"
                          onClick={toggleIgnoreWhitespace}
                        >
                          <span class="diff-options-item-main">
                            <span>Ignore whitespace</span>
                          </span>
                          <span class="diff-options-check" aria-hidden="true">
                            <Show when={ignoreWhitespace()}>
                              <Check />
                            </Show>
                          </span>
                        </button>
                        <button
                          type="button"
                          role="menuitemcheckbox"
                          class="diff-options-item"
                          data-diff-word-diff-toggle
                          aria-checked={showWordDiffs()}
                          title="Highlight intra-line word changes"
                          onClick={toggleWordDiffs}
                        >
                          <span class="diff-options-item-main">
                            <span>Word diffs</span>
                          </span>
                          <span class="diff-options-check" aria-hidden="true">
                            <Show when={showWordDiffs()}>
                              <Check />
                            </Show>
                          </span>
                        </button>
                        <div class="diff-options-sep" role="separator" />
                        <button
                          type="button"
                          role="menuitem"
                          class="diff-options-item"
                          data-diff-collapse-all
                          aria-pressed={allCollapsed()}
                          onClick={() => {
                            toggleCollapseAll();
                            setOptionsOpen(false);
                            optionsBtnEl?.focus();
                          }}
                        >
                          <span class="diff-options-item-main">
                            <Show
                              when={allCollapsed()}
                              fallback={<ChevronsDownUp />}
                            >
                              <ChevronsUpDown />
                            </Show>
                            <span>
                              {allCollapsed() ? "Expand all" : "Collapse all"}
                            </span>
                          </span>
                        </button>
                        </div>
                      </Portal>
                    </Show>
                  </div>
                </div>
              </Show>
            </div>
          )}
        </Show>
      </div>

      <div class="diff-workspace">
        <Show when={!diffError() && diffDoc() && files().length > 0 && sidebarOpen()}>
          <aside class="diff-sidebar" data-diff-sidebar>
            <Show
              when={
                !isStackedSidebar() ||
                files().length > 5 ||
                treeFilter() !== "" ||
                viewedCount() > 0
              }
            >
              <div class="diff-sidebar-head">
                <div class="diff-tree-search">
                  <Search />
                  <input
                    ref={treeFilterInputEl}
                    type="text"
                    class="diff-tree-filter-input"
                    data-diff-tree-filter
                    aria-label="Filter changed files"
                    placeholder="Filter files…"
                    value={treeFilter()}
                    onInput={(ev) => updateTreeFilter(ev.currentTarget.value)}
                    onKeyDown={(ev) => {
                      if (ev.key === "Escape" && treeFilter()) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        updateTreeFilter("");
                        return;
                      }
                      if (ev.key === "ArrowDown") {
                        const rows = visibleTreeRows();
                        if (rows.length === 0) return;
                        ev.preventDefault();
                        ev.stopPropagation();
                        const target =
                          (treeFilter().trim()
                            ? rows.find((r) => r.kind === "file")
                            : undefined) ?? rows[0]!;
                        focusTreeRow(target.key);
                        return;
                      }
                      if (ev.key === "Enter") {
                        const rows = visibleTreeRows();
                        if (rows.length === 0) return;
                        const firstFile = rows.find((r) => r.kind === "file");
                        ev.preventDefault();
                        ev.stopPropagation();
                        if (firstFile) {
                          setFocusedTreeKey(firstFile.key);
                          jumpToFile(firstFile.path);
                        } else {
                          focusTreeRow(rows[0]!.key);
                        }
                      }
                    }}
                  />
                  <Show when={treeFilter().length > 0}>
                    <button
                      type="button"
                      class="diff-tree-filter-clear"
                      data-diff-tree-filter-clear
                      title="Clear filter"
                      aria-label="Clear filter"
                      onClick={() => {
                        updateTreeFilter("");
                        treeFilterInputEl?.focus();
                      }}
                    >
                      <X />
                    </button>
                  </Show>
                </div>
                <Show when={viewedCount() > 0}>
                  <span
                    class="diff-viewed-progress muted mono"
                    data-diff-viewed-progress
                  >
                    {viewedCount()}/{files().length} viewed
                  </span>
                </Show>
              </div>
            </Show>
            <nav
              ref={fileListEl}
              class="diff-file-list"
              data-diff-file-list
              role="tree"
              aria-label="Changed files"
              onKeyDown={onDiffTreeKeyDown}
            >
              <Show
                when={fileTree().length > 0}
                fallback={
                  <div class="diff-tree-empty muted">No matching files</div>
                }
              >
                {renderTreeNodes(fileTree(), 0)}
              </Show>
            </nav>
          </aside>
          <Show when={!isStackedSidebar()}>
            <div
              class="diff-sidebar-resizer"
              data-diff-sidebar-resizer
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize file tree sidebar"
              aria-valuemin={SIDEBAR_MIN_WIDTH}
              aria-valuemax={SIDEBAR_MAX_WIDTH}
              aria-valuenow={Math.round(sidebarWidth())}
              onPointerDown={startSidebarResize}
              onKeyDown={onSidebarResizeKeyDown}
              onDblClick={(ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                resetSidebarWidth();
              }}
            />
          </Show>
        </Show>

        <div class="diff-main-wrap">
          <Show when={findOpen()}>
            <div
              class="find-bar row diff-find-bar"
              role="search"
              aria-label="Find in diff"
              data-find-bar
              data-diff-find-bar
              data-ui-control
            >
              <input
                ref={findInputEl}
                type="text"
                data-find-input
                data-diff-find-input
                classList={{
                  "find-unmatched":
                    Boolean(findQuery().trim()) && findTotal() === 0,
                }}
                aria-label="Find in diff"
                placeholder="Find in diff…"
                value={findQuery()}
                onInput={(e) => setFindQuery(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (isImeEvent(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    stepFind(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    closeFindBar();
                  }
                }}
              />
              <small
                class="muted find-count"
                classList={{
                  "find-unmatched":
                    Boolean(findQuery().trim()) && findTotal() === 0,
                }}
                data-find-count
                data-diff-find-count
                data-find-unmatched={
                  findQuery().trim() && findTotal() === 0 ? "true" : undefined
                }
              >
                {findQuery().trim()
                  ? `${findTotal() ? findIdx() + 1 : 0} / ${findTotal()}`
                  : ""}
              </small>
              <button
                type="button"
                class="find-case-btn"
                classList={{ chosen: findCaseSensitive() }}
                data-find-case
                data-diff-find-case
                title="Match case"
                aria-label="Match case"
                aria-pressed={findCaseSensitive()}
                onClick={() => setFindCaseSensitive((v) => !v)}
              >
                Aa
              </button>
              <button
                type="button"
                title="Previous match (⇧⌘G)"
                aria-label="Previous match"
                data-find-prev
                data-diff-find-prev
                disabled={!findTotal()}
                onClick={() => stepFind(-1)}
              >
                <ChevronUp />
              </button>
              <button
                type="button"
                title="Next match (⌘G)"
                aria-label="Next match"
                data-find-next
                data-diff-find-next
                disabled={!findTotal()}
                onClick={() => stepFind(1)}
              >
                <ChevronDown />
              </button>
              <button
                type="button"
                title="Close find (Esc)"
                aria-label="Close find"
                data-find-close
                data-diff-find-close
                onClick={closeFindBar}
              >
                <X />
              </button>
            </div>
          </Show>
          <div
            class="scroll document diff-main"
            ref={scroller}
            onScroll={onScrollerScroll}
          >
          <div class="doc-inner diff-main-inner">
            <Show
              when={
                turnScope() !== "all" &&
                activeTurnResolution().previews.length > 0
              }
            >
              {(() => {
                const previews = () => activeTurnResolution().previews;
                const expanded = () => {
                  const explicit = turnPreviewsOpen();
                  if (explicit !== null) return explicit;
                  return !data.loading && files().length === 0;
                };
                return (
                  <section
                    class="diff-turn-previews"
                    data-diff-turn-previews
                    data-expanded={expanded() ? "true" : "false"}
                  >
                    <button
                      type="button"
                      class="diff-turn-previews-toggle"
                      data-diff-turn-previews-toggle
                      aria-expanded={expanded()}
                      onClick={() => setTurnPreviewsOpen(!expanded())}
                    >
                      <Show
                        when={expanded()}
                        fallback={<ChevronRight class="disclosure" />}
                      >
                        <ChevronDown class="disclosure" />
                      </Show>
                      <span class="diff-turn-previews-title">
                        Recorded tool previews ({previews().length})
                      </span>
                      <span class="diff-turn-previews-hint muted">
                        Snapshot from built-in file tools; working copy below
                        may differ
                      </span>
                    </button>
                    <Show when={expanded()}>
                      <div
                        class="diff-turn-previews-list"
                        data-diff-turn-previews-list
                      >
                        <For each={previews()}>
                          {(item) => {
                            const badge = editKindBadge(item.kind);
                            return (
                              <div
                                class="diff-turn-preview-item"
                                data-diff-turn-preview={item.relPath}
                              >
                                <div class="diff-turn-preview-meta">
                                  <span
                                    class={`diff-status ${badge.cls}`}
                                    title={badge.label}
                                    aria-label={badge.label}
                                  >
                                    {badge.code}
                                  </span>
                                  <span
                                    class="mono truncate"
                                    title={item.relPath}
                                  >
                                    {item.displayPath}
                                  </span>
                                  <Show when={item.workspace}>
                                    {(ws) => (
                                      <span class="file-ws-badge mono">
                                        .workspaces/{ws()}
                                      </span>
                                    )}
                                  </Show>
                                  <Show when={turnScope() === "agent_all"}>
                                    <span class="muted mono diff-turn-preview-turn">
                                      Turn {item.turnNumber}
                                    </span>
                                  </Show>
                                </div>
                                <RetainedDiffPreviewView
                                  preview={item.preview}
                                />
                              </div>
                            );
                          }}
                        </For>
                      </div>
                    </Show>
                  </section>
                );
              })()}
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
                      <div class="diff-error-actions">
                        <button
                          type="button"
                          class="primary"
                          data-diff-retry
                          disabled={data.loading}
                          onClick={() => setRefreshSeq((n) => n + 1)}
                        >
                          {data.loading ? "Retrying…" : "Retry"}
                        </button>
                      </div>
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
                        disabled={
                          isStale() || diffIsRemote() || !diffProjectRoot()
                        }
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
                        disabled={
                          isStale() || diffIsRemote() || !diffProjectRoot()
                        }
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
                    <For
                      each={visibleFiles()}
                      fallback={
                        <div
                          class="diff-empty-state"
                          data-diff-empty-state
                          data-diff-filtered-empty={
                            isFiltered() ? "true" : undefined
                          }
                        >
                          <GitCommitHorizontal class="diff-empty-icon" />
                          <div class="diff-empty-title">
                            {isFiltered()
                              ? "No working-copy changes for these files"
                              : "No differences"}
                          </div>
                          <div class="diff-empty-subtitle muted">
                            {isFiltered()
                              ? "Clear the file filter to inspect other changes."
                              : "The selected revision has no changed files."}
                          </div>
                        </div>
                      }
                    >
                      {(f, fi) => {
                        const meta = statusMeta(f.status);
                        const counts = () => displayCountsForFile(f);
                        const displayInfo = () => displayFileMap().get(f.path);
                        const displayHunks = () => displayInfo()?.hunks ?? [];
                        const hiddenWsHunks = () =>
                          displayInfo()?.hiddenWhitespaceHunkCount ?? 0;
                        const pathParts = splitDiffDisplayPath(f);
                        const collapsed = () => isFileCollapsed(f.path);
                        const viewed = () => isFileViewed(f.path);
                        const autoCollapsed = isAutoCollapsedFile(f.path);
                        const eofKey = `${f.path}:eof`;
                        const eofState = () => expandedGaps()[eofKey];
                        const canExpandEof = () =>
                          displayHunks().length > 0 &&
                          !f.is_binary &&
                          !f.truncated_reason &&
                          eofState()?.hasMore !== false;
                        return (
                          <section
                            class="diff-file"
                            classList={{
                              collapsed: collapsed(),
                              viewed: viewed(),
                            }}
                            data-diff-file={f.path}
                            data-collapsed={collapsed() ? "true" : "false"}
                            data-viewed={viewed() ? "true" : "false"}
                            data-diff-auto-collapsed={
                              autoCollapsed ? "true" : undefined
                            }
                            ref={(el) => {
                              fileEls.set(f.path, el);
                              onCleanup(() => {
                                if (fileEls.get(f.path) === el) {
                                  fileEls.delete(f.path);
                                }
                              });
                            }}
                          >
                            <div class="diff-file-head">
                              <button
                                type="button"
                                class="diff-file-head-toggle"
                                data-diff-file-toggle={f.path}
                                aria-expanded={!collapsed()}
                                onClick={() => toggleFile(f.path)}
                              >
                                <span class="diff-file-chevron">
                                  <Show
                                    when={collapsed()}
                                    fallback={<ChevronDown />}
                                  >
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
                                <span
                                  class="diff-file-path mono"
                                  title={pathParts.full}
                                >
                                  <Show when={pathParts.dir}>
                                    <span class="diff-dir">{pathParts.dir}</span>
                                  </Show>
                                  <span class="diff-name">{pathParts.name}</span>
                                </span>
                                <Show when={autoCollapsed}>
                                  <span
                                    class="diff-generated-badge mono"
                                    data-diff-generated-badge
                                  >
                                    Generated
                                  </span>
                                </Show>
                                <Show
                                  when={f.is_binary}
                                  fallback={
                                    <span class="diff-counts mono">
                                      <span class="diff-add">
                                        +{counts().additions}
                                      </span>{" "}
                                      <span class="diff-del">
                                        −{counts().deletions}
                                      </span>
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
                              <div class="diff-file-head-actions">
                                <button
                                  type="button"
                                  class="diff-file-action-btn diff-file-copy-btn"
                                  data-diff-copy-file-path={f.path}
                                  data-copied={
                                    copiedFilePath() === f.path
                                      ? "true"
                                      : undefined
                                  }
                                  title={
                                    copiedFilePath() === f.path
                                      ? "Copied path"
                                      : `Copy path: ${f.path}`
                                  }
                                  aria-label={`Copy path ${f.path}`}
                                  onClick={(ev) => {
                                    ev.stopPropagation();
                                    void copyFilePath(f.path);
                                  }}
                                >
                                  <Show
                                    when={copiedFilePath() === f.path}
                                    fallback={<Copy />}
                                  >
                                    <Check />
                                  </Show>
                                </button>
                                <Show when={f.status !== "deleted"}>
                                  <button
                                    type="button"
                                    class="diff-file-action-btn"
                                    data-diff-open-file={f.path}
                                    disabled={isExternalWorkspace()}
                                    title={
                                      isExternalWorkspace()
                                        ? "Cannot open external workspace files in this project's editor"
                                        : `Open ${f.path} in editor`
                                    }
                                    aria-label={
                                      isExternalWorkspace()
                                        ? `Cannot open external workspace file ${f.path}`
                                        : `Open ${f.path} in editor`
                                    }
                                    onClick={(ev) => {
                                      ev.stopPropagation();
                                      openFileInTab(f.path);
                                    }}
                                  >
                                    <ExternalLink />
                                    <span>Open</span>
                                  </button>
                                </Show>
                                <label
                                  class="diff-viewed-label"
                                  onClick={(ev) => ev.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    data-diff-viewed-checkbox={f.path}
                                    checked={viewed()}
                                    onChange={(ev) =>
                                      setFileViewed(
                                        f.path,
                                        ev.currentTarget.checked,
                                      )
                                    }
                                  />
                                  <span>Viewed</span>
                                </label>
                              </div>
                            </div>

                            <Show when={!collapsed()}>
                              <div
                                class="diff-file-body"
                                data-diff-file-body={f.path}
                              >
                                <Show when={f.truncated_reason}>
                                  <div
                                    class="muted diff-file-notice"
                                    data-diff-truncated={f.path}
                                  >
                                    {f.truncated_reason}
                                  </div>
                                </Show>
                                <Show when={f.mode_changed}>
                                  <div class="muted diff-file-notice">
                                    File mode changed
                                  </div>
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
                                  <div class="muted diff-file-notice">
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
                                    <>
                                      <Show when={hiddenWsHunks() > 0}>
                                        <div
                                          class="muted diff-file-notice"
                                          data-diff-ws-hidden-notice={f.path}
                                          data-diff-ws-hidden-count={hiddenWsHunks()}
                                        >
                                          {displayHunks().length === 0
                                            ? `Whitespace-only changes hidden (${hiddenWsHunks()} ${hiddenWsHunks() === 1 ? "hunk" : "hunks"})`
                                            : `${hiddenWsHunks()} whitespace-only ${hiddenWsHunks() === 1 ? "hunk" : "hunks"} hidden`}
                                        </div>
                                      </Show>
                                      <For each={displayHunks()}>
                                        {(h) => {
                                          const origHi = h.origHunkIndex;
                                          const hunkId = () =>
                                            `${fi()}:${origHi}`;
                                          const isActiveHunk = () =>
                                            activeHunkId() === hunkId();
                                          const gap = () =>
                                            gapDescriptor(f, origHi);
                                          const gapState = () => {
                                            const g = gap();
                                            return g
                                              ? expandedGaps()[g.key]
                                              : undefined;
                                          };
                                          const renderExpanderBar = () => {
                                            const g = gap();
                                            if (!g || g.remaining <= 0)
                                              return null;
                                            const state = gapState();
                                            const count = g.fetchCount;
                                            const showStep =
                                              g.remaining > EXPAND_STEP;
                                            const showExpandAll =
                                              g.remaining <= MAX_EXPAND_ALL_GAP;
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
                                                      onClick={() =>
                                                        void expandGap(
                                                          f,
                                                          origHi,
                                                          false,
                                                        )
                                                      }
                                                    >
                                                      <UnfoldVertical />
                                                      <span>{stepLabel}</span>
                                                    </button>
                                                  </Show>
                                                  <Show when={showExpandAll}>
                                                    <button
                                                      type="button"
                                                      class="diff-expand-bar diff-expand-all"
                                                      data-diff-expand-all={
                                                        g.key
                                                      }
                                                      disabled={state?.loading}
                                                      onClick={() =>
                                                        void expandGap(
                                                          f,
                                                          origHi,
                                                          true,
                                                        )
                                                      }
                                                    >
                                                      <Show when={!showStep}>
                                                        <UnfoldVertical />
                                                      </Show>
                                                      <span>
                                                        {expandAllLabel}
                                                      </span>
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
                                            if (
                                              !state ||
                                              state.lines.length === 0
                                            )
                                              return null;
                                            return (
                                              <pre
                                                class="diff-hunk diff-expanded-context"
                                                data-diff-expanded-context={`${f.path}:${origHi}`}
                                              >
                                                {renderDiffLines(
                                                  () => state.lines,
                                                  f.path,
                                                  `gap:${f.path}:${origHi}`,
                                                  d().spec_label,
                                                )}
                                              </pre>
                                            );
                                          };
                                          return (
                                            <>
                                              <Show
                                                when={gap()?.direction === "up"}
                                              >
                                                {renderExpanderBar()}
                                                {renderExpandedBlock()}
                                              </Show>
                                              <Show
                                                when={
                                                  gap()?.direction === "down"
                                                }
                                              >
                                                {renderExpandedBlock()}
                                                {renderExpanderBar()}
                                              </Show>
                                              <pre
                                                class="diff-hunk"
                                                classList={{
                                                  "active-hunk": isActiveHunk(),
                                                  "is-split":
                                                    effectiveMode() === "split",
                                                }}
                                                data-diff-hunk-id={hunkId()}
                                                data-active-hunk={
                                                  isActiveHunk()
                                                    ? "true"
                                                    : undefined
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
                                                    if (
                                                      hunkEls.get(id) === el
                                                    ) {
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
                                                  `hunk:${f.path}:${origHi}`,
                                                  d().spec_label,
                                                )}
                                              </pre>
                                            </>
                                          );
                                        }}
                                      </For>
                                      <Show
                                        when={
                                          (eofState()?.lines.length ?? 0) > 0
                                        }
                                      >
                                        <pre
                                          class="diff-hunk diff-expanded-context"
                                          data-diff-expanded-context={eofKey}
                                        >
                                          {renderDiffLines(
                                            () => eofState()?.lines ?? [],
                                            f.path,
                                            `eof:${f.path}`,
                                            d().spec_label,
                                          )}
                                        </pre>
                                      </Show>
                                      <Show when={canExpandEof()}>
                                        <div class="diff-expand-wrap diff-expand-eof">
                                          <div class="diff-expand-actions">
                                            <button
                                              type="button"
                                              class="diff-expand-bar"
                                              data-diff-expand={eofKey}
                                              disabled={eofState()?.loading}
                                              onClick={() =>
                                                void expandEofGap(f)
                                              }
                                            >
                                              <UnfoldVertical />
                                              <span>
                                                {eofState()?.loading
                                                  ? "Loading context…"
                                                  : `Show ${EXPAND_STEP} more lines`}
                                              </span>
                                            </button>
                                          </div>
                                          <Show when={eofState()?.error}>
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
                                      </Show>
                                    </>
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
                          Show{" "}
                          {Math.min(VISIBLE_FILES_STEP, remainingFileCount())}{" "}
                          more{" "}
                          {Math.min(
                            VISIBLE_FILES_STEP,
                            remainingFileCount(),
                          ) === 1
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
                          Showing {visibleFiles().length} of {files().length}{" "}
                          files
                        </span>
                      </div>
                    </Show>
                  </>
                )}
              </Show>
            </Show>
          </div>
        </div>
        </div>
      </div>

      <Show when={sessionRefs().length > 0 && reviewTrayOpen()}>
        <section
          class="diff-review-tray"
          data-diff-review-tray
          aria-label="Review comments"
        >
          <div class="diff-review-tray-head">
            <span class="diff-review-tray-title">
              <MessageSquare />
              <span>Review items</span>
              <span class="diff-review-count mono">
                {sessionRefs().length}
              </span>
            </span>
            <button
              type="button"
              class="diff-review-tray-close"
              aria-label="Hide review tray"
              title="Hide review tray"
              onClick={() => setReviewTrayOpen(false)}
            >
              <X />
            </button>
          </div>
          <ul class="diff-review-tray-list">
            <For each={sessionRefs()}>
              {(item) => {
                const isEditing = () => editingTrayUid() === item.uid;
                const locationLabel = () =>
                  item.diff
                    ? `${item.diff.filePath} · ${formatDiffLineRange(item.diff.side, item.diff.startLine, item.diff.endLine)}`
                    : item.title;
                const quotePreview = () => {
                  const lines = (item.text || "").split("\n");
                  const head = lines.slice(0, 2).join(" / ");
                  return head.length > 140 ? head.slice(0, 140) + "…" : head;
                };
                return (
                  <li
                    class="diff-review-tray-item"
                    classList={{ stale: !!item.stale }}
                    data-review-tray-item={item.uid}
                    data-review-tray-stale={item.stale ? "true" : "false"}
                  >
                    <div class="diff-review-tray-item-top">
                      <span
                        class="diff-review-tray-location mono truncate"
                        data-review-tray-location
                        title={locationLabel()}
                      >
                        {locationLabel()}
                      </span>
                      <Show when={item.stale}>
                        <span
                          class="diff-stale-badge"
                          data-diff-ref-stale
                          title="This comment could not be matched in the current diff"
                        >
                          Stale
                        </span>
                      </Show>
                      <div class="diff-review-tray-actions">
                        <Show when={item.diff}>
                          <button
                            type="button"
                            class="diff-review-action-btn"
                            data-review-tray-jump
                            disabled={!!item.stale}
                            title={
                              item.stale
                                ? "Line no longer present in current diff"
                                : "Jump to line"
                            }
                            aria-label="Jump to line"
                            onClick={() => jumpToDiffReference(item)}
                          >
                            <CornerDownRight />
                          </button>
                        </Show>
                        <button
                          type="button"
                          class="diff-review-action-btn"
                          data-review-tray-edit
                          title="Edit comment"
                          aria-label="Edit comment"
                          onClick={() => {
                            const draftKey = trayCommentDraftKey(
                              p.view.session_key,
                              item.uid,
                            );
                            setTrayEditFocusToken(++nextTrayEditFocusToken);
                            setEditingTrayUid(item.uid);
                            setEditingTrayNote(
                              getCommentDraft(draftKey) || item.note,
                            );
                          }}
                        >
                          <Pencil />
                        </button>
                        <button
                          type="button"
                          class="diff-review-action-btn"
                          data-review-tray-delete
                          title="Delete comment"
                          aria-label="Delete comment"
                          onClick={() => {
                            if (editingTrayUid() === item.uid) {
                              setEditingTrayUid(null);
                            }
                            removeReference(p.view.session_key, item.uid);
                          }}
                        >
                          <Trash2 />
                        </button>
                      </div>
                    </div>
                    <Show when={quotePreview()}>
                      <div
                        class="diff-review-tray-quote mono truncate"
                        data-review-tray-quote
                      >
                        {quotePreview()}
                      </div>
                    </Show>
                    <Show
                      when={isEditing()}
                      fallback={
                        <div
                          class="diff-review-tray-note"
                          data-review-tray-note
                        >
                          {item.note || (
                            <span class="muted">Quoted reference</span>
                          )}
                        </div>
                      }
                    >
                      <form
                        class="diff-review-tray-edit-form row"
                        onSubmit={(ev) => {
                          ev.preventDefault();
                          clearCommentDraft(
                            trayCommentDraftKey(p.view.session_key, item.uid),
                          );
                          updateReference(p.view.session_key, item.uid, {
                            note: editingTrayNote().trim(),
                          });
                          setEditingTrayUid(null);
                        }}
                      >
                        <CommentEditor
                          class="fill"
                          dataReviewTrayEditInput
                          ariaLabel="Edit review comment"
                          value={editingTrayNote()}
                          onInput={(val) => {
                            setEditingTrayNote(val);
                            recordCommentDraftEdit(
                              trayCommentDraftKey(p.view.session_key, item.uid),
                              val,
                            );
                          }}
                          onSubmit={() => {
                            clearCommentDraft(
                              trayCommentDraftKey(p.view.session_key, item.uid),
                            );
                            updateReference(p.view.session_key, item.uid, {
                              note: editingTrayNote().trim(),
                            });
                            setEditingTrayUid(null);
                            setTrayEditFocusToken(0);
                          }}
                          onCancel={() => {
                            clearCommentDraft(
                              trayCommentDraftKey(p.view.session_key, item.uid),
                            );
                            const wasInRoot =
                              !!rootEl &&
                              document.activeElement instanceof Node &&
                              rootEl.contains(document.activeElement);
                            setEditingTrayUid(null);
                            setTrayEditFocusToken(0);
                            if (
                              wasInRoot &&
                              rootEl?.isConnected &&
                              (!document.activeElement ||
                                document.activeElement === document.body ||
                                document.activeElement === document.documentElement)
                            ) {
                              rootEl.focus({ preventScroll: true });
                            }
                          }}
                          focusToken={trayEditFocusToken()}
                          onAutoFocused={(tok) => {
                            if (trayEditFocusToken() === tok) {
                              setTrayEditFocusToken(0);
                            }
                          }}
                        />
                        <button
                          type="submit"
                          class="primary"
                          data-review-tray-save
                        >
                          Save
                        </button>
                        <button
                          type="button"
                          data-review-tray-cancel
                          onClick={() => {
                            clearCommentDraft(
                              trayCommentDraftKey(p.view.session_key, item.uid),
                            );
                            setEditingTrayUid(null);
                          }}
                        >
                          Cancel
                        </button>
                      </form>
                    </Show>
                  </li>
                );
              }}
            </For>
          </ul>
        </section>
      </Show>
    </div>
  );
}
