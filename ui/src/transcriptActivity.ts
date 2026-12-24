import type {
  DeterministicActivityGroup,
  TranscriptItem,
  TurnCompletionState,
} from "./bridge-contract";

type Turn = Extract<TranscriptItem, { kind: "turn" }>;

function singleLine(raw: string): string {
  return raw.replace(/\s*\n+\s*/g, " ⏎ ");
}

export function fmtElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  return (sec >= 60 ? Math.floor(sec / 60) + "m " : "") + (sec % 60) + "s";
}

export function fmtDurationLabel(durationMs?: number | null): string {
  if (durationMs == null) return "Worked";
  const sec = Math.max(0, Math.round(durationMs / 1000));
  return (
    "Worked for " +
    (sec >= 60 ? Math.floor(sec / 60) + "m " : "") +
    (sec % 60) +
    "s"
  );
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
