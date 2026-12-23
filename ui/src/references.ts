import { createSignal } from "solid-js";
import type { VcsDiffDocument } from "./bridge-contract";
import { local, persist } from "./model";

export type ReferenceSourceKind = "diff" | "file" | "artifact" | "transcript";

export interface DiffAnchor {
  filePath: string;
  side: "old" | "new" | "ctx";
  startLine: number | null;
  endLine: number | null;
  revLabel: string;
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
  stale?: boolean;
  createdAt: number;
  updatedAt: number;
}

export type NewReferenceInput = Omit<
  ReferenceItem,
  "uid" | "sessionKey" | "createdAt" | "updatedAt"
> & { uid?: string };

export type ReferencePatch = Partial<
  Pick<ReferenceItem, "note" | "title" | "text" | "anchor" | "diff" | "stale">
>;

const STORAGE_PREFIX = "references:";

const [storeMap, setStoreMap] = createSignal<Record<string, ReferenceItem[]>>(
  {},
);
const hydratedSessions = new Set<string>();

function storageKey(sessionKey: string): string {
  return STORAGE_PREFIX + sessionKey;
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
  return {
    uid: obj.uid,
    sessionKey:
      typeof obj.sessionKey === "string" && obj.sessionKey
        ? obj.sessionKey
        : sessionKey,
    source:
      obj.source === "diff" ||
      obj.source === "file" ||
      obj.source === "artifact" ||
      obj.source === "transcript"
        ? obj.source
        : obj.diff
          ? "diff"
          : obj.selector
            ? "artifact"
            : typeof obj.pane === "string" && obj.pane.startsWith("file:")
              ? "file"
              : "transcript",
    title: obj.title,
    text: typeof obj.text === "string" ? obj.text : "",
    note: typeof obj.note === "string" ? obj.note : "",
    pane: typeof obj.pane === "string" ? obj.pane : "chat",
    anchor: typeof obj.anchor === "string" ? obj.anchor : undefined,
    turn: typeof obj.turn === "string" ? obj.turn : undefined,
    subpath: Array.isArray(obj.subpath) ? obj.subpath : undefined,
    inActivity: typeof obj.inActivity === "boolean" ? obj.inActivity : undefined,
    selector: typeof obj.selector === "string" ? obj.selector : undefined,
    diff: obj.diff && typeof obj.diff === "object" ? { ...obj.diff } : undefined,
    stale: typeof obj.stale === "boolean" ? obj.stale : undefined,
    createdAt: typeof obj.createdAt === "number" ? obj.createdAt : now,
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : now,
  };
}

function loadSessionFromStorage(sessionKey: string): ReferenceItem[] {
  const raw = local<unknown>(storageKey(sessionKey), null);
  if (!Array.isArray(raw)) return [];
  const out: ReferenceItem[] = [];
  for (const entry of raw) {
    const item = normalizeLegacyOrStoredItem(sessionKey, entry);
    if (item) out.push(item);
  }
  return out;
}

function persistSession(sessionKey: string, items: ReferenceItem[]): void {
  if (items.length === 0) {
    try {
      localStorage.removeItem("pt:" + storageKey(sessionKey));
    } catch {
      // Ignore storage errors.
    }
    return;
  }
  persist(storageKey(sessionKey), items);
}

function ensureHydrated(sessionKey: string): ReferenceItem[] {
  if (!sessionKey) return [];
  if (!hydratedSessions.has(sessionKey)) {
    hydratedSessions.add(sessionKey);
    const loaded = loadSessionFromStorage(sessionKey);
    if (loaded.length > 0) {
      setStoreMap((prev) => {
        if (prev[sessionKey]?.length) return prev;
        return { ...prev, [sessionKey]: loaded };
      });
    }
  }
  return storeMap()[sessionKey] ?? [];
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
  const existing = ensureHydrated(sessionKey);
  const now = Date.now();
  const uid = input.uid || crypto.randomUUID();
  const item: ReferenceItem = {
    ...input,
    uid,
    sessionKey,
    diff: input.diff ? { ...input.diff } : undefined,
    createdAt: now,
    updatedAt: now,
  };
  const next = [...existing.filter((r) => r.uid !== uid), item];
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  persistSession(sessionKey, next);
  return item;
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
      updatedAt: Date.now(),
    };
    return updated;
  });
  if (!updated) return undefined;
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  persistSession(sessionKey, next);
  return updated;
}

export function removeReference(sessionKey: string, uid: string): void {
  const existing = ensureHydrated(sessionKey);
  const next = existing.filter((item) => item.uid !== uid);
  if (next.length === existing.length) return;
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  persistSession(sessionKey, next);
}

export function clearSessionReferences(sessionKey: string): void {
  const existing = ensureHydrated(sessionKey);
  if (existing.length === 0) return;
  setStoreMap((prev) => {
    if (!(sessionKey in prev)) return prev;
    const { [sessionKey]: _, ...rest } = prev;
    return rest;
  });
  persistSession(sessionKey, []);
}

export function syncSessionReferencesFromDraft(
  sessionKey: string,
  draftRefs: Array<Partial<ReferenceItem>>,
): void {
  if (!sessionKey) return;
  const existing = ensureHydrated(sessionKey);
  const byUid = new Map<string, ReferenceItem>();
  for (const item of existing) {
    byUid.set(item.uid, item);
  }
  let changed = false;
  for (const raw of draftRefs) {
    const normalized = normalizeLegacyOrStoredItem(sessionKey, raw);
    if (!normalized) continue;
    if (!byUid.has(normalized.uid)) {
      byUid.set(normalized.uid, normalized);
      changed = true;
    }
  }
  if (!changed) return;
  const next = Array.from(byUid.values());
  setStoreMap((prev) => ({ ...prev, [sessionKey]: next }));
  persistSession(sessionKey, next);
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

function collectSideLines(
  file: VcsDiffDocument["files"][number],
  side: "old" | "new" | "ctx",
): CandidateLine[] {
  const out: CandidateLine[] = [];
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (side === "old") {
        if (line.old_line != null) {
          out.push({ num: line.old_line, text: line.text });
        }
      } else if (side === "new") {
        if (line.new_line != null) {
          out.push({ num: line.new_line, text: line.text });
        }
      } else {
        const num = line.new_line ?? line.old_line;
        out.push({ num, text: line.text });
      }
    }
  }
  return out;
}

function normalizeLineText(text: string): string {
  return text.trim();
}

export function reanchorDiffAnchor(
  anchor: DiffAnchor,
  doc: VcsDiffDocument,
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

  const lines = collectSideLines(file, anchor.side);
  const quoteLines = anchor.quote.split("\n");
  const windowLen = quoteLines.length;
  if (windowLen === 0 || lines.length < windowLen) {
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

  // 1. Exact position + quote check
  if (targetStart != null) {
    for (let i = 0; i <= lines.length - windowLen; i += 1) {
      const first = lines[i]!;
      const last = lines[i + windowLen - 1]!;
      if (first.num === targetStart && last.num === targetEnd) {
        let exact = true;
        for (let j = 0; j < windowLen; j += 1) {
          if (
            lines[i + j]!.text !== quoteLines[j]! &&
            normalizeLineText(lines[i + j]!.text) !==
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

  // 2. Fuzzy re-anchor using quote + beforeText/afterText
  const wantBefore =
    anchor.beforeText !== undefined ? normalizeLineText(anchor.beforeText) : "";
  const wantAfter =
    anchor.afterText !== undefined ? normalizeLineText(anchor.afterText) : "";

  let bestScore = -Infinity;
  let bestStart: number | null = null;
  let bestEnd: number | null = null;

  for (let i = 0; i <= lines.length - windowLen; i += 1) {
    let allMatch = true;
    let allExact = true;
    for (let j = 0; j < windowLen; j += 1) {
      const cand = lines[i + j]!.text;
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
      const prevText = normalizeLineText(lines[i - 1]!.text);
      if (prevText === wantBefore) score += 20;
    }
    if (wantAfter && i + windowLen < lines.length) {
      const nextText = normalizeLineText(lines[i + windowLen]!.text);
      if (nextText === wantAfter) score += 20;
    }
    const candStart = lines[i]!.num;
    if (targetStart != null && candStart != null) {
      score -= Math.abs(candStart - targetStart) * 0.001;
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = candStart;
      bestEnd = lines[i + windowLen - 1]!.num;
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

export function reanchorDiffReferences(
  sessionKey: string,
  doc: VcsDiffDocument,
  workspace: string | null,
): void {
  const existing = ensureHydrated(sessionKey);
  if (existing.length === 0) return;

  let changed = false;
  const next = existing.map((item) => {
    if (item.source !== "diff" || !item.diff) return item;
    if ((item.diff.workspace ?? null) !== (workspace ?? null)) return item;

    const result = reanchorDiffAnchor(item.diff, doc);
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
  persistSession(sessionKey, next);
}
