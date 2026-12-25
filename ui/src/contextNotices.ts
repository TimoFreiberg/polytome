import type { TranscriptItem } from "./bridge-contract";
import { formatPromptPlainText } from "./polytokenRefs";
import { formatTurnPromptSnippet } from "./turnDiff";

export type LifecycleMarker = Extract<
  TranscriptItem,
  { kind: "lifecycle_marker" }
>;

const HISTORY_LOSS_NOTICE_IDS = new Set([
  "history-evicted",
  "history-truncated",
]);
const HISTORY_LOSS_NOTICE_KINDS = new Set([
  "history_evicted",
  "history_truncated",
]);

export function singleLine(raw: string): string {
  return raw.replace(/\s*\n+\s*/g, " ⏎ ");
}

/**
 * Real history-loss warnings emitted by pt-client's reducer with
 * `marker_type: "system_notice"` that must stay visible in the main transcript.
 */
export function isHistoryLossNotice(item: LifecycleMarker): boolean {
  if (HISTORY_LOSS_NOTICE_IDS.has(item.id)) return true;
  if (
    item.detail &&
    typeof item.detail === "object" &&
    !Array.isArray(item.detail)
  ) {
    const kind = (item.detail as Record<string, unknown>).kind;
    if (typeof kind === "string" && HISTORY_LOSS_NOTICE_KINDS.has(kind)) {
      return true;
    }
  }
  return false;
}

/**
 * Routine harness-injected `system_notice` markers (`SystemReminder` and
 * `SessionLifecycle`) that are surfaced in Session Info instead of the main
 * transcript.
 */
export function isRoutineSystemNotice(
  item: TranscriptItem,
): boolean {
  return (
    item.kind === "lifecycle_marker" &&
    item.marker_type === "system_notice" &&
    !isHistoryLossNotice(item)
  );
}

export interface InjectedContextGroup {
  readonly key: string;
  readonly label: string | null;
  readonly notices: readonly LifecycleMarker[];
}

/**
 * Group routine harness-injected `system_notice` markers from a transcript for
 * inspection in Session Info:
 * - If no turns exist yet, returns a single flat chronological group (`label: null`).
 * - Otherwise groups notices into `Session start` (notices before the first turn
 *   without a turn `rewind_target_id`) and per-turn buckets (`Turn N: <snippet>`)
 *   matching `rewind_target_id` or pending notices around turns.
 */
export function groupInjectedContextNotices(
  transcript: readonly TranscriptItem[],
): InjectedContextGroup[] {
  const turns: Array<{
    turnId: string;
    turnNumber: number;
    promptText: string;
  }> = [];
  const noticesByTurn = new Map<string, LifecycleMarker[]>();
  let fallbackTurnIndex = 0;

  for (const item of transcript) {
    if (item.kind !== "turn") continue;
    const turnIndex = item.turn_index ?? fallbackTurnIndex;
    fallbackTurnIndex = turnIndex + 1;
    turns.push({
      turnId: item.turn_id,
      turnNumber: turnIndex + 1,
      promptText: item.user_prompt?.text ?? "",
    });
    if (!noticesByTurn.has(item.turn_id)) {
      noticesByTurn.set(item.turn_id, []);
    }
  }

  if (turns.length === 0) {
    const flat: LifecycleMarker[] = [];
    for (const item of transcript) {
      if (item.kind === "lifecycle_marker" && isRoutineSystemNotice(item)) {
        flat.push(item);
      }
    }
    return flat.length > 0
      ? [{ key: "flat", label: null, notices: flat }]
      : [];
  }

  const sessionStartNotices: LifecycleMarker[] = [];
  let pendingNotices: LifecycleMarker[] = [];
  let seenFirstTurn = false;
  let lastTurnId: string | undefined;

  for (const item of transcript) {
    if (item.kind === "turn") {
      seenFirstTurn = true;
      if (pendingNotices.length > 0) {
        noticesByTurn.get(item.turn_id)!.push(...pendingNotices);
        pendingNotices = [];
      }
      lastTurnId = item.turn_id;
    } else if (
      item.kind === "lifecycle_marker" &&
      isRoutineSystemNotice(item)
    ) {
      const targetId = item.rewind_target_id;
      if (targetId && noticesByTurn.has(targetId)) {
        noticesByTurn.get(targetId)!.push(item);
      } else if (!seenFirstTurn) {
        sessionStartNotices.push(item);
      } else {
        pendingNotices.push(item);
      }
    }
  }

  if (pendingNotices.length > 0 && lastTurnId) {
    noticesByTurn.get(lastTurnId)!.push(...pendingNotices);
  }

  const groups: InjectedContextGroup[] = [];
  if (sessionStartNotices.length > 0) {
    groups.push({
      key: "session-start",
      label: "Session start",
      notices: sessionStartNotices,
    });
  }

  const emittedTurns = new Set<string>();
  for (const t of turns) {
    if (emittedTurns.has(t.turnId)) continue;
    emittedTurns.add(t.turnId);
    const list = noticesByTurn.get(t.turnId);
    if (!list || list.length === 0) continue;
    const snippet = formatTurnPromptSnippet(
      formatPromptPlainText(t.promptText),
      44,
    );
    const label = snippet
      ? `Turn ${t.turnNumber}: ${snippet}`
      : `Turn ${t.turnNumber}`;
    groups.push({
      key: `turn:${t.turnId}`,
      label,
      notices: list,
    });
  }

  return groups;
}
