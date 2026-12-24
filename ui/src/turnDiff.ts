/**
 * Z4: Per-turn agent edits grouping and retained DiffPreview extraction for DiffViewer.
 *
 * Operator note: The operator is skeptical of per-turn diff filtering in general —
 * for real workflows they prefer agents ending turns with clickable commit-range IDs,
 * and only find per-turn diff filtering useful for quick ad-hoc sessions.
 * Keep this feature strictly read-only, unobtrusive when unused, and honest about
 * working-copy attribution (never attribute dirty working-copy edits to an agent turn).
 */
import type {
  DiffPreviewSummary,
  EvidenceEntry,
  TranscriptItem,
  VcsDiffSpec,
} from "./bridge-contract";
import { formatPromptPlainText } from "./polytokenRefs";

export function shouldClearTurnFilterForSpec(spec: VcsDiffSpec): boolean {
  return spec.kind !== "working_copy";
}

export function sameDiffSpec(
  a: VcsDiffSpec | null,
  b: VcsDiffSpec | null,
): boolean {
  if (!a || !b || a.kind !== b.kind) return false;
  switch (a.kind) {
    case "working_copy":
    case "branch":
      return true;
    case "revision":
      return (
        a.rev.trim() ===
        (b as Extract<VcsDiffSpec, { kind: "revision" }>).rev.trim()
      );
    case "range": {
      const br = b as Extract<VcsDiffSpec, { kind: "range" }>;
      return a.from.trim() === br.from.trim() && a.to.trim() === br.to.trim();
    }
  }
}

export function shouldSyncRangeCommits(params: {
  isStale: boolean;
  hasDoc: boolean;
  selectedCommitId: string | null;
  loadedSpec: VcsDiffSpec | null;
  currentSpec: VcsDiffSpec;
}): boolean {
  return (
    !params.isStale &&
    params.hasDoc &&
    params.selectedCommitId === null &&
    sameDiffSpec(params.loadedSpec, params.currentSpec)
  );
}

export type TurnEditKind = "write" | "edit" | "delete";

export type TurnEditFile = {
  absPath: string;
  relPath: string;
  displayPath: string;
  workspace: string | null;
  kind: TurnEditKind;
  addedLines: number;
  removedLines: number;
  hasCounts: boolean;
};

export type TurnDiffScope = "all" | "agent_all" | `turn:${string}`;

export interface TurnDiffPreviewItem {
  key: string;
  absPath: string;
  relPath: string;
  displayPath: string;
  workspace: string | null;
  kind: TurnEditKind;
  turnNumber: number;
  preview: DiffPreviewSummary;
}

export interface TurnEvidenceGroup {
  scopeId: `turn:${string}`;
  turnId: string;
  turnNumber: number;
  promptSnippet: string;
  files: TurnEditFile[];
  previews: TurnDiffPreviewItem[];
  workspace: string | null;
}

export interface SessionTurnDiffSummary {
  turns: TurnEvidenceGroup[];
  allFiles: TurnEditFile[];
  allPreviews: TurnDiffPreviewItem[];
  allWorkspace: string | null;
}

export interface ResolvedTurnScope {
  valid: boolean;
  paths: string[];
  workspace: string | null;
  banner: string;
  previews: TurnDiffPreviewItem[];
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:/;

function normalizePosixSegments(
  raw: string,
): { isAbsolute: boolean; segments: string[]; escaped: boolean } | null {
  if (!raw || raw.includes("\0")) return null;
  if (raw.startsWith("\\") || WINDOWS_DRIVE_RE.test(raw)) return null;
  const isAbsolute = raw.startsWith("/");
  const segments: string[] = [];
  let escaped = false;
  for (const part of raw.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (segments.length > 0) {
        segments.pop();
      } else if (!isAbsolute) {
        escaped = true;
      }
      continue;
    }
    segments.push(part);
  }
  return { isAbsolute, segments, escaped };
}

/**
 * Resolves `rawPath` to a normalized project-relative POSIX path if and only if
 * it stays strictly inside `projectPath` (non-empty relative path without leading
 * `/`, `\`, Windows drive prefixes, or `..` traversal above root).
 * Returns `null` when the path is outside `projectPath`, invalid, or refers to
 * the project root directory itself.
 */
export function resolveProjectRelativePath(
  rawPath: string,
  projectPath?: string,
): string | null {
  const parsed = normalizePosixSegments(rawPath);
  if (!parsed || parsed.escaped) return null;

  if (!parsed.isAbsolute) {
    if (parsed.segments.length === 0) return null;
    return parsed.segments.join("/");
  }

  if (!projectPath) return null;
  const root = normalizePosixSegments(projectPath);
  if (!root || !root.isAbsolute) return null;

  if (parsed.segments.length <= root.segments.length) return null;
  for (let i = 0; i < root.segments.length; i += 1) {
    if (parsed.segments[i] !== root.segments[i]) return null;
  }
  return parsed.segments.slice(root.segments.length).join("/");
}

export function toRepoRelative(
  absPath: string,
  projectPath?: string,
): {
  relPath: string;
  displayPath: string;
  workspace: string | null;
  inProject: boolean;
} {
  const resolved = resolveProjectRelativePath(absPath, projectPath);
  if (resolved === null) {
    return {
      relPath: absPath,
      displayPath: absPath,
      workspace: null,
      inProject: false,
    };
  }
  if (resolved.startsWith(".workspaces/")) {
    const rest = resolved.slice(".workspaces/".length);
    const slash = rest.indexOf("/");
    if (slash > 0) {
      return {
        relPath: resolved,
        workspace: rest.slice(0, slash),
        displayPath: rest.slice(slash + 1),
        inProject: true,
      };
    }
  }
  return {
    relPath: resolved,
    displayPath: resolved,
    workspace: null,
    inProject: true,
  };
}

export function buildTurnEdits(
  entries: EvidenceEntry[],
  projectPath?: string,
): TurnEditFile[] {
  const byPath = new Map<string, TurnEditFile>();
  const seenCallsByPath = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (
      entry.kind !== "write" &&
      entry.kind !== "edit" &&
      entry.kind !== "delete"
    ) {
      continue;
    }
    const { relPath, displayPath, workspace, inProject } = toRepoRelative(
      entry.abs_path,
      projectPath,
    );
    if (!inProject) {
      continue;
    }
    let item = byPath.get(relPath);
    if (!item) {
      item = {
        absPath: entry.abs_path,
        relPath,
        displayPath,
        workspace,
        kind: entry.kind,
        addedLines: 0,
        removedLines: 0,
        hasCounts: false,
      };
      byPath.set(relPath, item);
    } else {
      item.kind = entry.kind;
    }
    const preview = entry.diff_preview;
    if (preview) {
      let dup = false;
      if (entry.call_id) {
        const callKey = `${entry.subagent_id ?? ""}\0${entry.call_id}`;
        let seen = seenCallsByPath.get(relPath);
        if (!seen) {
          seen = new Set<string>();
          seenCallsByPath.set(relPath, seen);
        }
        if (seen.has(callKey)) {
          dup = true;
        } else {
          seen.add(callKey);
        }
      }
      if (!dup) {
        item.addedLines += preview.added_lines;
        item.removedLines += preview.removed_lines;
        item.hasCounts = true;
      }
    }
  }
  return Array.from(byPath.values());
}

export function chooseDiffWorkspace(files: TurnEditFile[]): string | null {
  const counts = new Map<string, number>();
  for (const f of files) {
    const key = f.workspace ?? "";
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  let bestKey = "";
  let bestCount = -1;
  for (const [key, count] of counts.entries()) {
    if (
      count > bestCount ||
      (count === bestCount &&
        (key === "" || (bestKey !== "" && key.localeCompare(bestKey) < 0)))
    ) {
      bestKey = key;
      bestCount = count;
    }
  }
  return bestKey || null;
}

export function formatTurnPromptSnippet(
  raw?: string | null,
  maxLen = 36,
): string {
  const single = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!single) return "";
  if (single.length <= maxLen) return single;
  return `${single.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function turnScopeOptionLabel(group: TurnEvidenceGroup): string {
  const count =
    group.files.length === 1 ? "1 file" : `${group.files.length} files`;
  if (group.promptSnippet) {
    return `Turn ${group.turnNumber}: ${group.promptSnippet} (${count})`;
  }
  return `Turn ${group.turnNumber} (${count})`;
}

function collectTurnPreviews(
  entries: EvidenceEntry[],
  turnNumber: number,
  projectPath?: string,
): TurnDiffPreviewItem[] {
  const out: TurnDiffPreviewItem[] = [];
  const seenCallsByPath = new Map<string, Set<string>>();
  let seq = 0;
  for (const entry of entries) {
    if (
      entry.kind !== "write" &&
      entry.kind !== "edit" &&
      entry.kind !== "delete"
    ) {
      continue;
    }
    const preview = entry.diff_preview;
    if (!preview) continue;
    const { relPath, displayPath, workspace, inProject } = toRepoRelative(
      entry.abs_path,
      projectPath,
    );
    if (!inProject) continue;
    if (entry.call_id) {
      const callKey = `${entry.subagent_id ?? ""}\0${entry.call_id}`;
      let seen = seenCallsByPath.get(relPath);
      if (!seen) {
        seen = new Set<string>();
        seenCallsByPath.set(relPath, seen);
      }
      if (seen.has(callKey)) continue;
      seen.add(callKey);
    }
    out.push({
      key: `${turnNumber}:${entry.subagent_id ?? ""}:${entry.call_id ?? seq}:${relPath}`,
      absPath: entry.abs_path,
      relPath,
      displayPath,
      workspace,
      kind: entry.kind,
      turnNumber,
      preview,
    });
    seq += 1;
  }
  return out;
}

export function buildSessionTurnDiffSummary(
  transcript: TranscriptItem[],
  entries: EvidenceEntry[],
  projectPath?: string,
): SessionTurnDiffSummary {
  const empty: SessionTurnDiffSummary = {
    turns: [],
    allFiles: [],
    allPreviews: [],
    allWorkspace: null,
  };
  if (entries.length === 0) return empty;

  const turnMeta: Array<{
    turnId: string;
    turnIndex: number;
    promptText: string;
  }> = [];
  const byPromptOrTurnId = new Map<string, string>();
  const byIndex = new Map<number, string>();

  let fallbackTurnIndex = 0;
  for (const item of transcript) {
    if (item.kind !== "turn") continue;
    const turnIndex = item.turn_index ?? fallbackTurnIndex;
    turnMeta.push({
      turnId: item.turn_id,
      turnIndex,
      promptText: item.user_prompt?.text ?? "",
    });
    byIndex.set(turnIndex, item.turn_id);
    byPromptOrTurnId.set(item.turn_id, item.turn_id);
    if (item.prompt_id) {
      byPromptOrTurnId.set(item.prompt_id, item.turn_id);
    }
    fallbackTurnIndex = turnIndex + 1;
  }
  if (turnMeta.length === 0) return empty;

  const minMaterializedTurnIndex = turnMeta.reduce(
    (min, meta) => (meta.turnIndex < min ? meta.turnIndex : min),
    turnMeta[0].turnIndex,
  );

  const grouped = new Map<string, EvidenceEntry[]>();
  const unloadedByTurnIndex = new Map<number, EvidenceEntry[]>();
  const survivingEditEntries: EvidenceEntry[] = [];
  for (const ev of entries) {
    if (ev.kind !== "write" && ev.kind !== "edit" && ev.kind !== "delete") {
      continue;
    }
    const promptId = ev.prompt_id?.trim();
    const targetTurnId = promptId
      ? byPromptOrTurnId.get(promptId)
      : byIndex.get(ev.turn_index);
    if (targetTurnId) {
      let bucket = grouped.get(targetTurnId);
      if (!bucket) {
        bucket = [];
        grouped.set(targetTurnId, bucket);
      }
      bucket.push(ev);
      survivingEditEntries.push(ev);
      continue;
    }
    // Surviving session evidence from older turns not currently materialized in the
    // transcript window (unloaded or evicted) still belongs to session-wide `agent_all`,
    // while stale/rewound entries at or beyond the materialized window remain excluded.
    if (ev.turn_index < minMaterializedTurnIndex) {
      let bucket = unloadedByTurnIndex.get(ev.turn_index);
      if (!bucket) {
        bucket = [];
        unloadedByTurnIndex.set(ev.turn_index, bucket);
      }
      bucket.push(ev);
      survivingEditEntries.push(ev);
    }
  }

  const turns: TurnEvidenceGroup[] = [];
  const allPreviews: TurnDiffPreviewItem[] = [];
  const unloadedTurnIndices = Array.from(unloadedByTurnIndex.keys()).sort(
    (a, b) => a - b,
  );
  for (const unloadedIdx of unloadedTurnIndices) {
    const list = unloadedByTurnIndex.get(unloadedIdx);
    if (!list || list.length === 0) continue;
    allPreviews.push(...collectTurnPreviews(list, unloadedIdx + 1, projectPath));
  }

  for (const meta of turnMeta) {
    const list = grouped.get(meta.turnId);
    if (!list || list.length === 0) continue;
    const files = buildTurnEdits(list, projectPath);
    if (files.length === 0) continue;
    const turnNumber = meta.turnIndex + 1;
    const previews = collectTurnPreviews(list, turnNumber, projectPath);
    allPreviews.push(...previews);
    turns.push({
      scopeId: `turn:${meta.turnId}`,
      turnId: meta.turnId,
      turnNumber,
      promptSnippet: formatTurnPromptSnippet(
        formatPromptPlainText(meta.promptText),
      ),
      files,
      previews,
      workspace: chooseDiffWorkspace(files),
    });
  }

  const allFiles = buildTurnEdits(survivingEditEntries, projectPath);
  return {
    turns,
    allFiles,
    allPreviews,
    allWorkspace: chooseDiffWorkspace(allFiles),
  };
}

export function resolveTurnScope(
  summary: SessionTurnDiffSummary,
  scope: TurnDiffScope,
): ResolvedTurnScope {
  if (scope === "all") {
    return {
      valid: true,
      paths: [],
      workspace: null,
      banner: "",
      previews: [],
    };
  }
  if (scope === "agent_all") {
    if (summary.allFiles.length === 0) {
      return {
        valid: false,
        paths: [],
        workspace: null,
        banner: "",
        previews: [],
      };
    }
    return {
      valid: true,
      paths: summary.allFiles.map((f) => f.relPath),
      workspace: summary.allWorkspace,
      banner:
        "Working copy · may include other edits (all agent-edited files · via tools)",
      previews: summary.allPreviews,
    };
  }
  const group = summary.turns.find((t) => t.scopeId === scope);
  if (!group) {
    return {
      valid: false,
      paths: [],
      workspace: null,
      banner: "",
      previews: [],
    };
  }
  return {
    valid: true,
    paths: group.files.map((f) => f.relPath),
    workspace: group.workspace,
    banner: `Working copy · may include other edits (Turn ${group.turnNumber} · via tools)`,
    previews: group.previews,
  };
}
