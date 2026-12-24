import { createSignal } from "solid-js";
import type { VcsDiffDocument, VcsDiffSpec } from "./bridge-contract";

export type ReferenceSourceKind =
  | "diff"
  | "file"
  | "artifact"
  | "transcript"
  | "terminal";

export interface TerminalAnchor {
  sessionKey: string;
  terminalId: string | null;
  cwd: string;
  label: string;
}

export interface DiffAnchor {
  filePath: string;
  side: "old" | "new" | "ctx";
  startLine: number | null;
  endLine: number | null;
  revLabel: string;
  comparisonScope?: string | null;
  workspace?: string | null;
  resolvedFromCommit?: string | null;
  resolvedToCommit?: string | null;
  quote: string;
  beforeText?: string;
  afterText?: string;
}

export interface ReferenceItem {
  uid: string;
  sessionKey: string;
  source: ReferenceSourceKind;
  title: string;
  text: string;
  note: string;
  pane: string;
  anchor?: string;
  turn?: string;
  subpath?: number[];
  inActivity?: boolean;
  selector?: string;
  diff?: DiffAnchor;
  terminal?: TerminalAnchor;
  stale?: boolean;
  createdAt: number;
  updatedAt: number;
}

type ReferenceBaseInput = Omit<
  ReferenceItem,
  | "uid"
  | "sessionKey"
  | "source"
  | "diff"
  | "terminal"
  | "createdAt"
  | "updatedAt"
> & { uid?: string };

export type NewReferenceInput =
  | (ReferenceBaseInput & {
      source: "diff";
      diff: DiffAnchor;
      terminal?: undefined;
    })
  | (ReferenceBaseInput & {
      source: "terminal";
      terminal: TerminalAnchor;
      diff?: undefined;
    })
  | (ReferenceBaseInput & {
      source: Exclude<ReferenceSourceKind, "diff" | "terminal">;
      diff?: undefined;
      terminal?: undefined;
    });

export type ReferencePatch = Partial<
  Pick<
    ReferenceItem,
    "note" | "title" | "text" | "anchor" | "diff" | "terminal" | "stale"
  >
>;

const [storeMap, setStoreMap] = createSignal<Record<string, ReferenceItem[]>>(
  {},
);

type ReferenceEditListener = (session: string, uid: string, item?: ReferenceItem) => void;
const editListeners = new Set<ReferenceEditListener>();

export function onReferenceEdit(listener: ReferenceEditListener) {
  editListeners.add(listener);
  return () => editListeners.delete(listener);
}

type ReferencesRemovedListener = (
  sessionKey: string,
  uids: string[] | null,
) => void;
const referencesRemovedListeners = new Set<ReferencesRemovedListener>();

export function onReferencesRemoved(
  listener: ReferencesRemovedListener,
): () => void {
  referencesRemovedListeners.add(listener);
  return () => {
    referencesRemovedListeners.delete(listener);
  };
}

function notifyReferencesRemoved(
  sessionKey: string,
  uids: string[] | null,
): void {
  if (!sessionKey) return;
  if (uids !== null && uids.length === 0) return;
  for (const listener of referencesRemovedListeners) {
    listener(sessionKey, uids);
  }
}

function normalizeLegacyOrStoredItem(
  sessionKey: string,
  raw: unknown,
): ReferenceItem | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Partial<ReferenceItem>;
  if (typeof obj.uid !== "string" || !obj.uid) return null;
  if (typeof obj.title !== "string") return null;
  const now = Date.now();
  const normalizedDiff =
    obj.diff && typeof obj.diff === "object" ? { ...obj.diff } : undefined;
  const normalizedTerminal =
    obj.terminal && typeof obj.terminal === "object"
      ? {
          sessionKey:
            typeof obj.terminal.sessionKey === "string" &&
            obj.terminal.sessionKey
              ? obj.terminal.sessionKey
              : sessionKey,
          terminalId:
            typeof obj.terminal.terminalId === "string" &&
            obj.terminal.terminalId
              ? obj.terminal.terminalId
              : null,
          cwd: typeof obj.terminal.cwd === "string" ? obj.terminal.cwd : "",
          label:
            typeof obj.terminal.label === "string" && obj.terminal.label
              ? obj.terminal.label
              : "Terminal",
        }
      : undefined;
  const inferredSource: ReferenceSourceKind =
    obj.source === "diff"
      ? normalizedDiff
        ? "diff"
        : typeof obj.pane === "string" && obj.pane.startsWith("file:")
          ? "file"
          : "transcript"
      : obj.source === "terminal"
        ? normalizedTerminal
          ? "terminal"
          : "transcript"
        : obj.source === "file" ||
            obj.source === "artifact" ||
            obj.source === "transcript"
          ? obj.source
          : normalizedDiff
            ? "diff"
            : normalizedTerminal
              ? "terminal"
              : obj.selector
                ? "artifact"
                : typeof obj.pane === "string" && obj.pane.startsWith("file:")
                  ? "file"
                  : "transcript";
  return {
    uid: obj.uid,
    sessionKey:
      typeof obj.sessionKey === "string" && obj.sessionKey
        ? obj.sessionKey
        : sessionKey,
    source: inferredSource,
    title: obj.title,
    text: typeof obj.text === "string" ? obj.text : "",
    note: typeof obj.note === "string" ? obj.note : "",
    pane: typeof obj.pane === "string" ? obj.pane : "chat",
    anchor: typeof obj.anchor === "string" ? obj.anchor : undefined,
    turn: typeof obj.turn === "string" ? obj.turn : undefined,
    subpath: Array.isArray(obj.subpath) ? obj.subpath : undefined,
    inActivity: typeof obj.inActivity === "boolean" ? obj.inActivity : undefined,
    selector: typeof obj.selector === "string" ? obj.selector : undefined,
    diff: inferredSource === "diff" ? normalizedDiff : undefined,
    terminal: inferredSource === "terminal" ? normalizedTerminal : undefined,
    stale: typeof obj.stale === "boolean" ? obj.stale : undefined,
    createdAt: typeof obj.createdAt === "number" ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : now,
  };
}

function ensureHydrated(sessionKey: string): ReferenceItem[] {
  if (!sessionKey) return [];
  return storeMap()[sessionKey] ?? [];
}

export function resetAllReferences(): void {
  setStoreMap({});
}

export function getSessionReferences(sessionKey: string): ReferenceItem[] {
  if (!sessionKey) return [];
  ensureHydrated(sessionKey);
  return storeMap()[sessionKey] ?? [];
}

export function getReferenceByUid(
  sessionKey: string,
  uid: string,
): ReferenceItem | undefined {
  return getSessionReferences(sessionKey).find((item) => item.uid === uid);
}

export function addReference(
  sessionKey: string,
  input: NewReferenceInput,
): ReferenceItem {
  if (input.source === "diff" && !input.diff) {
    throw new Error("Diff references require a structured DiffAnchor");
  }
  if (input.source === "terminal" && !input.terminal) {
    throw new Error("Terminal references require a structured TerminalAnchor");
  }
  const existing = ensureHydrated(sessionKey);
  const now = Date.now();
  const uid = input.uid || crypto.randomUUID();
  const item: ReferenceItem = {
    ...input,
    uid,
    sessionKey,
    diff: input.diff ? { ...input.diff } : undefined,
    terminal: input.terminal ? { ...input.terminal } : undefined,
    createdAt: now,
    updatedAt: now,
  };
  const next = [...existing.filter((r) => r.uid !== uid), item];
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  for (const listener of editListeners) listener(sessionKey, uid, item);
  return item;
}

export function upsertSessionReference(
  sessionKey: string,
  item: ReferenceItem,
): ReferenceItem {
  if (!sessionKey) return item;
  const existing = ensureHydrated(sessionKey);
  const retargeted: ReferenceItem = {
    ...item,
    sessionKey,
    diff: item.diff ? { ...item.diff } : undefined,
    terminal: item.terminal
      ? {
          ...item.terminal,
          sessionKey:
            item.terminal.sessionKey === item.sessionKey
              ? sessionKey
              : item.terminal.sessionKey,
        }
      : undefined,
  };
  const next = [
    ...existing.filter((r) => r.uid !== retargeted.uid),
    retargeted,
  ];
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  for (const listener of editListeners) {
    listener(sessionKey, retargeted.uid, retargeted);
  }
  return retargeted;
}

export function updateReference(
  sessionKey: string,
  uid: string,
  patch: ReferencePatch,
): ReferenceItem | undefined {
  const existing = ensureHydrated(sessionKey);
  let updated: ReferenceItem | undefined;
  const next = existing.map((item) => {
    if (item.uid !== uid) return item;
    updated = {
      ...item,
      ...patch,
      diff:
        patch.diff !== undefined
          ? patch.diff
            ? { ...patch.diff }
            : undefined
          : item.diff,
      terminal:
        patch.terminal !== undefined
          ? patch.terminal
            ? { ...patch.terminal }
            : undefined
          : item.terminal,
      updatedAt: Date.now(),
    };
    return updated;
  });
  if (!updated) return undefined;
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  for (const listener of editListeners) listener(sessionKey, uid, updated);
  return updated;
}

export function removeReference(sessionKey: string, uid: string): void {
  const existing = ensureHydrated(sessionKey);
  const next = existing.filter((item) => item.uid !== uid);
  if (next.length !== existing.length) {
    setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  }
  for (const listener of editListeners) listener(sessionKey, uid);
  notifyReferencesRemoved(sessionKey, [uid]);
}

export function clearSessionReferences(sessionKey: string): void {
  const existing = ensureHydrated(sessionKey);
  if (existing.length > 0) {
    setStoreMap((prev) => {
      if (!(sessionKey in prev)) return prev;
      const { [sessionKey]: _, ...rest } = prev;
      return rest;
    });
  }
  notifyReferencesRemoved(sessionKey, null);
}

export function syncSessionReferencesFromDraft(
  sessionKey: string,
  draftRefs: Array<Partial<ReferenceItem>>,
): void {
  if (!sessionKey) return;
  const byUid = new Map<string, ReferenceItem>();
  for (const raw of draftRefs) {
    const normalized = normalizeLegacyOrStoredItem(sessionKey, raw);
    if (normalized) byUid.set(normalized.uid, normalized);
  }
  const next = Array.from(byUid.values());
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
}

export function workspaceDisplayLabel(ws: string): string {
  return ws.startsWith("/") ? ws : `.workspaces/${ws}`;
}

export function formatDiffLineRange(
  side: "old" | "new" | "ctx",
  startLine: number | null,
  endLine: number | null,
): string {
  if (startLine != null && endLine != null && endLine !== startLine) {
    return `${side} L${startLine}–L${endLine}`;
  }
  if (startLine != null) {
    return `${side} L${startLine}`;
  }
  return side;
}

export function buildDiffReferenceLabels(anchor: {
  filePath: string;
  side: "old" | "new" | "ctx";
  startLine: number | null;
  endLine: number | null;
  revLabel: string;
  workspace?: string | null;
}): { origin: string; shortLabel: string } {
  const rangePart = formatDiffLineRange(
    anchor.side,
    anchor.startLine,
    anchor.endLine,
  );
  const ws = anchor.workspace || null;
  const wsPrefix = ws ? `${workspaceDisplayLabel(ws)} · ` : "";
  return {
    origin: `${wsPrefix}${anchor.revLabel} · ${anchor.filePath} ${rangePart}`,
    shortLabel: ws
      ? `${workspaceDisplayLabel(ws)}/${anchor.filePath} (${rangePart} · ${anchor.revLabel})`
      : `${anchor.filePath} (${rangePart} · ${anchor.revLabel})`,
  };
}

export function buildTerminalReferenceTitle(anchor: {
  label?: string;
  cwd?: string;
}): string {
  const label = anchor.label?.trim() || "";
  if (label) return `Terminal · ${label}`;
  const cwd = anchor.cwd?.trim() || "";
  return cwd ? `Terminal · ${cwd}` : "Terminal";
}

export function serializeReference(r: ReferenceItem): string {
  return (
    "[" +
    r.title +
    (r.selector ? " · " + r.selector : "") +
    "]\n" +
    r.text
      .split("\n")
      .map((l) => "> " + l)
      .join("\n") +
    (r.note ? "\n" + r.note : "") +
    "\n"
  );
}

export interface ReanchorResult {
  matched: boolean;
  stale: boolean;
  filePath: string;
  startLine: number | null;
  endLine: number | null;
}

interface CandidateLine {
  num: number | null;
  text: string;
}

type DiffLineInput = VcsDiffDocument["files"][number]["hunks"][number]["lines"][number];

function extractSideLine(
  line: DiffLineInput,
  side: "old" | "new" | "ctx",
  isDeletedFile: boolean,
): CandidateLine | null {
  if (side === "old") {
    return line.old_line != null ? { num: line.old_line, text: line.text } : null;
  }
  if (side === "new") {
    return line.new_line != null ? { num: line.new_line, text: line.text } : null;
  }
  // For `ctx` anchors, collect only context rows using the same numbering
  // convention as selection (`new_line ?? old_line`), never including `del` or `add` rows.
  if (line.kind !== "context") {
    return null;
  }
  const num = isDeletedFile
    ? (line.old_line ?? line.new_line)
    : (line.new_line ?? line.old_line);
  return num != null ? { num, text: line.text } : null;
}

function collectSideRuns(
  file: VcsDiffDocument["files"][number],
  side: "old" | "new" | "ctx",
  extraLines?: DiffLineInput[],
): CandidateLine[][] {
  const isDeletedFile = file.status === "deleted";
  const byNum = new Map<number, CandidateLine>();
  const unnumberedRuns: CandidateLine[][] = [];

  // Insert expanded lines first so hunk lines take precedence on any overlap.
  if (extraLines && extraLines.length > 0) {
    for (const line of extraLines) {
      const cand = extractSideLine(line, side, isDeletedFile);
      if (!cand) continue;
      if (cand.num != null) {
        byNum.set(cand.num, cand);
      } else {
        unnumberedRuns.push([cand]);
      }
    }
  }

  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const cand = extractSideLine(line, side, isDeletedFile);
      if (!cand) continue;
      if (cand.num != null) {
        byNum.set(cand.num, cand);
      } else {
        unnumberedRuns.push([cand]);
      }
    }
  }

  const sorted = Array.from(byNum.values()).sort(
    (a, b) => (a.num as number) - (b.num as number),
  );
  const runs: CandidateLine[][] = [];
  let currentRun: CandidateLine[] = [];
  for (const entry of sorted) {
    if (
      currentRun.length > 0 &&
      (entry.num as number) !== (currentRun[currentRun.length - 1]!.num as number) + 1
    ) {
      runs.push(currentRun);
      currentRun = [];
    }
    currentRun.push(entry);
  }
  if (currentRun.length > 0) {
    runs.push(currentRun);
  }
  for (const r of unnumberedRuns) {
    runs.push(r);
  }
  return runs;
}

function normalizeLineText(text: string): string {
  return text.trim();
}

export function reanchorDiffAnchor(
  anchor: DiffAnchor,
  doc: VcsDiffDocument,
  extraLinesByFile?: Record<string, DiffLineInput[]>,
): ReanchorResult {
  const file =
    doc.files.find((f) => f.path === anchor.filePath) ??
    doc.files.find((f) => f.old_path === anchor.filePath);
  if (!file) {
    return {
      matched: false,
      stale: true,
      filePath: anchor.filePath,
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }

  const extraLines =
    extraLinesByFile?.[file.path] ??
    (file.old_path ? extraLinesByFile?.[file.old_path] : undefined);
  const runs = collectSideRuns(file, anchor.side, extraLines);
  const quoteLines = anchor.quote.split("\n");
  const windowLen = quoteLines.length;
  if (windowLen === 0 || runs.length === 0) {
    return {
      matched: false,
      stale: true,
      filePath: file.path,
      startLine: anchor.startLine,
      endLine: anchor.endLine,
    };
  }

  const targetStart = anchor.startLine;
  const targetEnd = anchor.endLine ?? anchor.startLine;

  // 1. Exact position + quote check within contiguous runs only
  if (targetStart != null) {
    for (const run of runs) {
      if (run.length < windowLen) continue;
      for (let i = 0; i <= run.length - windowLen; i += 1) {
        const first = run[i]!;
        const last = run[i + windowLen - 1]!;
        if (first.num === targetStart && last.num === targetEnd) {
          let exact = true;
          for (let j = 0; j < windowLen; j += 1) {
            if (
              run[i + j]!.text !== quoteLines[j]! &&
              normalizeLineText(run[i + j]!.text) !==
                normalizeLineText(quoteLines[j]!)
            ) {
              exact = false;
              break;
            }
          }
          if (exact) {
            return {
              matched: true,
              stale: false,
              filePath: file.path,
              startLine: first.num,
              endLine: last.num,
            };
          }
        }
      }
    }
  }

  // 2. Fuzzy re-anchor using quote + beforeText/afterText within contiguous runs only
  const wantBefore =
    anchor.beforeText !== undefined ? normalizeLineText(anchor.beforeText) : "";
  const wantAfter =
    anchor.afterText !== undefined ? normalizeLineText(anchor.afterText) : "";

  let bestScore = -Infinity;
  let bestStart: number | null = null;
  let bestEnd: number | null = null;

  for (const run of runs) {
    if (run.length < windowLen) continue;
    for (let i = 0; i <= run.length - windowLen; i += 1) {
      let allMatch = true;
      let allExact = true;
      for (let j = 0; j < windowLen; j += 1) {
        const cand = run[i + j]!.text;
        const want = quoteLines[j]!;
        if (cand !== want) {
          allExact = false;
          if (normalizeLineText(cand) !== normalizeLineText(want)) {
            allMatch = false;
            break;
          }
        }
      }
      if (!allMatch) continue;

      let score = allExact ? 10 : 5;
      if (wantBefore && i > 0) {
        const prevText = normalizeLineText(run[i - 1]!.text);
        if (prevText === wantBefore) score += 20;
      }
      if (wantAfter && i + windowLen < run.length) {
        const nextText = normalizeLineText(run[i + windowLen]!.text);
        if (nextText === wantAfter) score += 20;
      }
      const candStart = run[i]!.num;
      if (targetStart != null && candStart != null) {
        score -= Math.abs(candStart - targetStart) * 0.001;
      }
      if (score > bestScore) {
        bestScore = score;
        bestStart = candStart;
        bestEnd = run[i + windowLen - 1]!.num;
      }
    }
  }

  if (bestScore > -Infinity) {
    return {
      matched: true,
      stale: false,
      filePath: file.path,
      startLine: bestStart,
      endLine: bestEnd,
    };
  }

  return {
    matched: false,
    stale: true,
    filePath: file.path,
    startLine: anchor.startLine,
    endLine: anchor.endLine,
  };
}

export function diffComparisonScopeKey(spec: VcsDiffSpec): string {
  switch (spec.kind) {
    case "working_copy":
      return "working_copy";
    case "branch":
      return "branch";
    case "revision":
      return `revision:${spec.rev.trim()}`;
    case "range":
      return `range:${spec.from.trim()}..${spec.to.trim()}`;
  }
}

export function isSameDiffComparisonScope(
  anchor: DiffAnchor,
  doc: VcsDiffDocument,
  docScope?: string | null,
): boolean {
  const normalizedDocScope = docScope?.trim() || null;
  const normalizedAnchorScope = anchor.comparisonScope?.trim() || null;

  if (normalizedAnchorScope && normalizedDocScope) {
    if (normalizedAnchorScope !== normalizedDocScope) return false;
  } else {
    const anchorLabel = (anchor.revLabel || "").trim();
    const docLabel = (doc.spec_label || "").trim();
    if (!anchorLabel || !docLabel || anchorLabel !== docLabel) return false;
  }

  const isFloatingLiveScope =
    Boolean(doc.live_tree || doc.live_side) ||
    normalizedDocScope === "working_copy" ||
    normalizedDocScope === "branch";

  if (!isFloatingLiveScope) {
    if (
      anchor.resolvedFromCommit &&
      doc.resolved_from_commit &&
      anchor.resolvedFromCommit !== doc.resolved_from_commit
    ) {
      return false;
    }
    if (
      anchor.resolvedToCommit &&
      doc.resolved_to_commit &&
      anchor.resolvedToCommit !== doc.resolved_to_commit
    ) {
      return false;
    }
  }

  return true;
}

export function reanchorDiffReferences(
  sessionKey: string,
  doc: VcsDiffDocument,
  workspace: string | null,
  extraLinesByFile?: Record<string, DiffLineInput[]>,
  comparisonScope?: string | null,
): void {
  const existing = ensureHydrated(sessionKey);
  if (existing.length === 0) return;

  let changed = false;
  const next = existing.map((item) => {
    if (item.source !== "diff" || !item.diff) return item;
    if ((item.diff.workspace ?? null) !== (workspace ?? null)) return item;
    if (!isSameDiffComparisonScope(item.diff, doc, comparisonScope ?? null)) {
      return item;
    }

    const result = reanchorDiffAnchor(item.diff, doc, extraLinesByFile);
    const nextFrom = doc.resolved_from_commit ?? item.diff.resolvedFromCommit ?? null;
    const nextTo = doc.resolved_to_commit ?? item.diff.resolvedToCommit ?? null;
    const nextRevLabel = doc.spec_label || item.diff.revLabel;

    const moved =
      result.matched &&
      (result.filePath !== item.diff.filePath ||
        result.startLine !== item.diff.startLine ||
        result.endLine !== item.diff.endLine);
    const staleChanged = !!item.stale !== result.stale;
    const commitsChanged =
      result.matched &&
      (nextFrom !== (item.diff.resolvedFromCommit ?? null) ||
        nextTo !== (item.diff.resolvedToCommit ?? null));

    if (!moved && !staleChanged && !commitsChanged) return item;
    changed = true;

    const nextDiff: DiffAnchor = result.matched
      ? {
          ...item.diff,
          filePath: result.filePath,
          startLine: result.startLine,
          endLine: result.endLine,
          revLabel: nextRevLabel,
          resolvedFromCommit: nextFrom,
          resolvedToCommit: nextTo,
        }
      : item.diff;

    const labels = result.matched
      ? buildDiffReferenceLabels(nextDiff)
      : { origin: item.anchor ?? item.title, shortLabel: item.title };

    return {
      ...item,
      diff: nextDiff,
      stale: result.stale,
      title: result.matched ? labels.shortLabel : item.title,
      anchor: result.matched ? labels.origin : item.anchor,
      updatedAt: Date.now(),
    };
  });

  if (!changed) return;
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
}
