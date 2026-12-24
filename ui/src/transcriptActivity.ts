import type {
  DeterministicActivityGroup,
  TranscriptItem,
  TurnCompletionState,
  UnknownWireDiagnostic,
} from "./bridge-contract";
import type { LoadOlderHistoryStatus } from "./model";

type Turn = Extract<TranscriptItem, { kind: "turn" }>;

function singleLine(raw: string): string {
  return raw.replace(/\s*\n+\s*/g, " ⏎ ");
}

function formatDurationSeconds(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const remainder = `${seconds % 60}s`;
  if (hours > 0) return `${hours}h ${minutes}m ${remainder}`;
  if (minutes > 0) return `${minutes}m ${remainder}`;
  return remainder;
}

export function fmtElapsed(ms: number): string {
  return formatDurationSeconds(Math.max(0, Math.floor(ms / 1000)));
}

export function fmtDurationLabel(durationMs?: number | null): string {
  if (durationMs == null) return "Worked";
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  return `Worked for ${formatDurationSeconds(seconds)}`;
}

export function countTurnActivitySteps(
  groups: readonly DeterministicActivityGroup[],
): { toolSteps: number; thinkingSteps: number; totalSteps: number } {
  let toolSteps = 0;
  let thinkingSteps = 0;
  for (const g of groups) {
    for (const item of g.items) {
      if (item.tool_name === "thinking") {
        thinkingSteps += 1;
      } else {
        toolSteps += 1;
      }
    }
  }
  return {
    toolSteps,
    thinkingSteps,
    totalSteps: toolSteps + thinkingSteps,
  };
}

function formatCategoryPhrase(
  cat: string,
  n: number,
  capitalize: boolean,
): string | null {
  const cap = (s: string) => (capitalize ? s[0].toUpperCase() + s.slice(1) : s);
  switch (cat) {
    case "edit":
      return cap(`edited ${n} ${n === 1 ? "file" : "files"}`);
    case "read":
      return cap(`read ${n} ${n === 1 ? "file" : "files"}`);
    case "shell":
      return cap(`ran ${n} ${n === 1 ? "command" : "commands"}`);
    case "search":
      return cap(`ran ${n} ${n === 1 ? "search" : "searches"}`);
    case "subagent":
      return cap(`ran ${n} ${n === 1 ? "subagent" : "subagents"}`);
    case "job":
      return cap(`managed ${n} ${n === 1 ? "job" : "jobs"}`);
    case "mcp":
      return cap(`ran ${n} ${n === 1 ? "MCP call" : "MCP calls"}`);
    case "plan":
      return cap("updated plan");
    case "goal":
      return cap("updated goal");
    default:
      return null;
  }
}

export function summarizeActivityGroups(
  groups: readonly DeterministicActivityGroup[],
): string {
  const counts = new Map<string, number>();
  const order: string[] = [];
  let total = 0;

  for (const g of groups) {
    for (const item of g.items) {
      if (item.tool_name === "thinking") continue;
      total += 1;
      const cat = item.category || g.kind || "other";
      if (!counts.has(cat)) order.push(cat);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
  }

  if (total === 0) return "";
  if (groups.length === 1) {
    const latest = singleLine(groups[0].label || "").trim();
    if (latest) return latest;
  }

  const phrases = order
    .slice(0, 3)
    .map(
      (cat, idx) =>
        formatCategoryPhrase(cat, counts.get(cat) ?? 0, idx === 0) ??
        `${counts.get(cat) ?? 0} ${(counts.get(cat) ?? 0) === 1 ? "tool call" : "tool calls"}`,
    );
  if (phrases.length > 0) return phrases.join(", ");
  return singleLine(groups[groups.length - 1].label);
}

function summarizeCompletedActivity(
  groups: readonly DeterministicActivityGroup[],
): string {
  const { toolSteps, thinkingSteps, totalSteps } = countTurnActivitySteps(groups);
  if (totalSteps === 0) return "";

  if (toolSteps === 0 && thinkingSteps > 0) {
    return `${thinkingSteps} ${thinkingSteps === 1 ? "thinking step" : "thinking steps"}`;
  }

  const counts = new Map<string, number>();
  const order: string[] = [];
  let hasUnknownCategory = false;

  for (const g of groups) {
    for (const item of g.items) {
      if (item.tool_name === "thinking") continue;
      const cat = item.category || g.kind || "other";
      if (!counts.has(cat)) order.push(cat);
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
      if (formatCategoryPhrase(cat, 1, false) === null) {
        hasUnknownCategory = true;
      }
    }
  }

  // Keep the collapsed summary line calm and scannable: use concise category
  // phrasing for 1–2 known categories, and fall back to total step count for
  // broad multi-category or generic tool runs.
  if (!hasUnknownCategory && order.length >= 1 && order.length <= 2) {
    const phrases = order
      .map((cat, idx) =>
        formatCategoryPhrase(cat, counts.get(cat) ?? 0, idx === 0),
      )
      .filter((s): s is string => s !== null);
    if (phrases.length > 0) return phrases.join(", ");
  }

  return `${totalSteps} ${totalSteps === 1 ? "step" : "steps"}`;
}

export function resolveTurnDurationMs(
  turn: Pick<Turn, "started_at_ms" | "ended_at_ms" | "completion">,
): number | null {
  const comp = turn.completion;
  if ("duration_ms" in comp && comp.duration_ms != null) {
    return comp.duration_ms;
  }
  if (
    turn.started_at_ms != null &&
    turn.ended_at_ms != null &&
    turn.ended_at_ms >= turn.started_at_ms
  ) {
    return turn.ended_at_ms - turn.started_at_ms;
  }
  return null;
}

export function formatCompletedTurnSummary(
  turn: Pick<
    Turn,
    "activity_groups" | "started_at_ms" | "ended_at_ms" | "completion"
  >,
): { primary: string; detail: string } {
  const durationMs = resolveTurnDurationMs(turn);
  const activity = summarizeCompletedActivity(turn.activity_groups);

  if (durationMs != null) {
    return {
      primary: fmtDurationLabel(durationMs),
      detail: activity,
    };
  }
  if (activity) {
    return {
      primary: activity,
      detail: "",
    };
  }
  return {
    primary: "Worked",
    detail: "",
  };
}

export function formatStepCountLabel(
  groups: readonly DeterministicActivityGroup[],
): string {
  const { totalSteps } = countTurnActivitySteps(groups);
  if (totalSteps === 0) return "";
  return `${totalSteps} ${totalSteps === 1 ? "step" : "steps"}`;
}

/**
 * Determine whether a turn's activity block is expanded.
 *
 * - Running (`in_progress`) turns keep live activity visible by default unless
 *   the user explicitly collapsed them (`liveExpanded[turnId] === false`).
 * - Completed / failed / cancelled turns collapse by default unless the user
 *   explicitly expanded them after completion (`terminalExpanded[turnId]`) or
 *   explicitly re-expanded them while running (`liveExpanded[turnId] === true`).
 */
export function isTurnActivityExpanded(
  state: TurnCompletionState["state"],
  turnId: string,
  liveExpanded: Readonly<Record<string, boolean>>,
  terminalExpanded: Readonly<Record<string, boolean>>,
): boolean {
  if (state === "in_progress") {
    return liveExpanded[turnId] ?? true;
  }
  if (turnId in terminalExpanded) {
    return terminalExpanded[turnId];
  }
  return liveExpanded[turnId] === true;
}

export function stripInlineMarkdown(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`|\*)/g, "")
    .replace(/(^|[^\w])_+|_+(?=[^\w]|$)/g, "$1");
}

export function textIncludesNeedle(text: string | null | undefined, needle: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  if (lower.includes(needle)) return true;
  const stripped = stripInlineMarkdown(lower);
  return stripped.includes(needle) || stripped.includes(stripInlineMarkdown(needle));
}

export interface TranscriptJumpTarget {
  readonly sessionKey: string;
  readonly turnIndex: number;
  readonly promptId?: string;
  readonly role?: string;
  readonly matchedText?: string;
  readonly nonce: number;
}

export interface JumpableTurnEntry {
  readonly turnIndex: number;
  readonly turn: Pick<
    Turn,
    | "turn_id"
    | "turn_index"
    | "prompt_id"
    | "user_prompt"
    | "final_answer_markdown"
    | "pre_answer_prose"
  >;
}

function matchesTranscriptJumpSnippet(
  entry: JumpableTurnEntry,
  needle: string,
  role?: string,
): boolean {
  const normalizedRole = role?.trim().toLowerCase();
  const inPrompt = textIncludesNeedle(entry.turn.user_prompt?.text, needle);
  if (normalizedRole === "user") {
    return inPrompt;
  }
  const inAnswer = textIncludesNeedle(entry.turn.final_answer_markdown, needle);
  const inProse = entry.turn.pre_answer_prose.some((prose) =>
    textIncludesNeedle(prose, needle),
  );
  if (normalizedRole === "assistant") {
    return inAnswer || inProse;
  }
  return inPrompt || inAnswer || inProse;
}

export function resolveTranscriptJumpTarget<T extends JumpableTurnEntry>(
  entries: readonly T[],
  jump: Pick<
    TranscriptJumpTarget,
    "turnIndex" | "promptId" | "role" | "matchedText"
  >,
  hasOlderHistory: boolean,
): T | undefined {
  if (jump.promptId) {
    return entries.find(
      (e) =>
        e.turn.prompt_id === jump.promptId ||
        e.turn.turn_id === jump.promptId,
    );
  }

  const needle = jump.matchedText?.trim().toLowerCase() || "";
  const hasAuthoritativeIndices = entries.some((e) => e.turn.turn_index != null);

  if (hasAuthoritativeIndices) {
    const byIndex = entries.find((e) =>
      e.turn.turn_index != null
        ? e.turn.turn_index === jump.turnIndex
        : e.turnIndex === jump.turnIndex,
    );
    if (!byIndex) {
      return undefined;
    }
    if (!needle || matchesTranscriptJumpSnippet(byIndex, needle, jump.role)) {
      return byIndex;
    }
    return undefined;
  }

  if (!hasOlderHistory) {
    const byIndex = entries.find((e) => e.turnIndex === jump.turnIndex);
    if (
      byIndex &&
      (!needle || matchesTranscriptJumpSnippet(byIndex, needle, jump.role))
    ) {
      return byIndex;
    }
  }

  // Without authoritative turn_index on loaded turns:
  // only accept a match verified by snippet text within the hit role.
  if (needle) {
    return entries.find((e) =>
      matchesTranscriptJumpSnippet(e, needle, jump.role),
    );
  }
  return undefined;
}

const MAX_JUMP_HISTORY_PAGES = 200;
const MAX_JUMP_STALE_RETRIES = 5;

function transcriptItemProgressKey(item: TranscriptItem | undefined): string {
  if (!item) return "";
  if (item.kind === "turn") return `turn:${item.turn_id}`;
  if (item.kind === "lifecycle_marker") return `marker:${item.id}`;
  return `unknown:${item.diagnostic.id}`;
}

export interface JumpHistoryPageSnapshot {
  readonly token: string | null | undefined;
  readonly itemsLen: number;
  readonly firstItemKey: string;
}

export function createJumpHistoryProgressTracker(
  maxPages = MAX_JUMP_HISTORY_PAGES,
  maxStaleRetries = MAX_JUMP_STALE_RETRIES,
) {
  const visitedTokens = new Set<string>();
  let pagesLoaded = 0;
  let staleRetries = 0;

  return {
    beginPage(
      token: string | null | undefined,
      items: readonly TranscriptItem[],
    ): JumpHistoryPageSnapshot | null {
      if (pagesLoaded >= maxPages) return null;
      if (token !== undefined && token !== null) {
        if (visitedTokens.has(token)) return null;
        visitedTokens.add(token);
      }
      return {
        token,
        itemsLen: items.length,
        firstItemKey: transcriptItemProgressKey(items[0]),
      };
    },
    completePage(
      snapshot: JumpHistoryPageSnapshot,
      nextToken: string | null | undefined,
      nextHasOlder: boolean,
      nextItems: readonly TranscriptItem[],
      status: LoadOlderHistoryStatus = "loaded",
    ): boolean {
      pagesLoaded += 1;
      if (status === "stale") {
        staleRetries += 1;
        if (staleRetries > maxStaleRetries) return false;
      }
      if (!nextHasOlder) return true;
      if (pagesLoaded >= maxPages) return false;
      if (snapshot.token !== undefined || nextToken !== undefined) {
        if (nextToken === snapshot.token) return false;
        if (
          nextToken !== undefined &&
          nextToken !== null &&
          visitedTokens.has(nextToken)
        ) {
          return false;
        }
        return true;
      }
      const nextFirstKey = transcriptItemProgressKey(nextItems[0]);
      return (
        nextItems.length > snapshot.itemsLen ||
        nextFirstKey !== snapshot.firstItemKey
      );
    },
  };
}

/**
 * Determine whether a global-search jump targets text hidden inside
 * `pre_answer_prose` (which lives inside the collapsible activity container)
 * rather than already-visible prompt or final-answer text.
 */
export function shouldRevealActivityForTranscriptJump(
  turn: Pick<
    Turn,
    "pre_answer_prose" | "user_prompt" | "final_answer_markdown"
  >,
  matchedText?: string,
  role?: string,
): boolean {
  const needle = matchedText?.trim().toLowerCase() ?? "";
  if (!needle) return false;
  const normalizedRole = role?.trim().toLowerCase();
  if (normalizedRole === "user") {
    return false;
  }
  const inProse = turn.pre_answer_prose.some((prose) =>
    textIncludesNeedle(prose, needle),
  );
  if (!inProse) return false;
  if (normalizedRole === "assistant") {
    return !textIncludesNeedle(turn.final_answer_markdown, needle);
  }
  const inVisible =
    textIncludesNeedle(turn.user_prompt?.text, needle) ||
    textIncludesNeedle(turn.final_answer_markdown, needle);
  return !inVisible;
}

export function transcriptJumpSection(
  turn: Pick<Turn, "pre_answer_prose" | "user_prompt" | "final_answer_markdown">,
  matchedText?: string,
  role?: string,
): "prompt" | "activity" | "answer" | null {
  const needle = matchedText?.trim().toLowerCase();
  if (!needle) return null;
  const speaker = role?.trim().toLowerCase();
  if (speaker === "user" ||
      (speaker !== "assistant" && textIncludesNeedle(turn.user_prompt?.text, needle))) {
    return "prompt";
  }
  return shouldRevealActivityForTranscriptJump(turn, matchedText, role)
    ? "activity"
    : "answer";
}

export interface TurnActivityVisibilityInput {
  readonly state: TurnCompletionState["state"];
  readonly hasActivityContent: boolean;
  readonly storedExpanded: boolean;
  readonly findRevealed: boolean;
  readonly findDismissed: boolean;
  readonly searchJumpRevealed: boolean;
}

export function canToggleTurnActivity(
  state: TurnCompletionState["state"],
  hasActivityContent: boolean,
): boolean {
  return state !== "in_progress" || hasActivityContent;
}

export function isTurnActivityVisible(
  input: TurnActivityVisibilityInput,
): boolean {
  if (!canToggleTurnActivity(input.state, input.hasActivityContent)) {
    return false;
  }
  const forcedByFind = input.findRevealed && !input.findDismissed;
  return input.storedExpanded || forcedByFind || input.searchJumpRevealed;
}

export interface TurnActivityToggleResult {
  readonly nextStoredExpanded: boolean;
  readonly dismissFindReveal: boolean;
  readonly clearSearchJumpReveal: boolean;
}

/**
 * Reconcile a user click on the turn-activity disclosure button against the
 * effective visibility (not just stored expansion) and ignore clicks when
 * there is nothing to disclose.
 */
export function computeTurnActivityToggle(
  input: TurnActivityVisibilityInput,
): TurnActivityToggleResult | null {
  if (!canToggleTurnActivity(input.state, input.hasActivityContent)) {
    return null;
  }
  const currentlyVisible = isTurnActivityVisible(input);
  const nextVisible = !currentlyVisible;
  if (nextVisible) {
    return {
      nextStoredExpanded: true,
      dismissFindReveal: false,
      clearSearchJumpReveal: false,
    };
  }
  return {
    nextStoredExpanded: false,
    dismissFindReveal: input.findRevealed,
    clearSearchJumpReveal: input.searchJumpRevealed,
  };
}

const UNKNOWN_WIRE_STREAM_LABELS: Record<string, string> = {
  sync: "sync",
  daemon_event: "daemon event",
  history: "history",
  http_response: "HTTP response",
};

/**
 * Produce a concise, specific summary for an unknown-wire diagnostic card so
 * operators can immediately identify the affected stream, wire type, and
 * unhandled field path(s) without opening the raw JSON disclosure.
 */
export function formatUnknownWireSummary(
  diagnostic: Partial<
    Pick<
      UnknownWireDiagnostic,
      "stream" | "reason" | "wire_type" | "unhandled_field_paths"
    >
  >,
): string {
  const streamRaw =
    typeof diagnostic.stream === "string" ? diagnostic.stream.trim() : "";
  const streamLabel = streamRaw
    ? (UNKNOWN_WIRE_STREAM_LABELS[streamRaw] ?? streamRaw)
    : "wire";
  const wireType =
    typeof diagnostic.wire_type === "string" ? diagnostic.wire_type.trim() : "";
  const paths = Array.isArray(diagnostic.unhandled_field_paths)
    ? diagnostic.unhandled_field_paths
        .map((p) => (typeof p === "string" ? p.trim() : ""))
        .filter(Boolean)
    : [];
  const fieldsText =
    paths.length > 2
      ? `${paths.slice(0, 2).join(", ")} (+${paths.length - 2} more)`
      : paths.join(", ");

  if (diagnostic.reason === "unhandled_fields") {
    const noun = paths.length === 1 ? "field" : "fields";
    const subject = wireType
      ? `Unhandled ${streamLabel} ${noun} on ${wireType}`
      : `Unhandled ${streamLabel} ${noun}`;
    return fieldsText ? `${subject}: ${fieldsText}` : subject;
  }

  if (diagnostic.reason === "unknown_variant") {
    return wireType
      ? `Unknown ${streamLabel} message: ${wireType}`
      : `Unknown ${streamLabel} message variant`;
  }

  if (diagnostic.reason === "decode_error") {
    return wireType
      ? `Failed to decode ${streamLabel} message (${wireType})`
      : `Failed to decode ${streamLabel} message`;
  }

  const parts = [`Unhandled ${streamLabel} diagnostic`];
  if (wireType) parts.push(wireType);
  if (fieldsText) parts.push(fieldsText);
  return parts.join(": ");
}

/**
 * Prepare an unknown-wire transcript item for pretty-printed JSON display by
 * parsing `diagnostic.raw_json` into a structured value when it is valid JSON,
 * falling back to the original string if parsing fails.
 */
export function formatUnknownWireValue<
  T extends { diagnostic: Pick<UnknownWireDiagnostic, "raw_json"> },
>(item: T) {
  const raw = item.diagnostic.raw_json;
  let parsedRaw: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsedRaw = JSON.parse(raw);
    } catch {
      parsedRaw = raw;
    }
  }
  return {
    ...item,
    diagnostic: {
      ...item.diagnostic,
      raw_json: parsedRaw,
    },
  };
}
