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

/**
 * Known routine `SessionLifecycleKind` values per Polytoken v0.10.5+ OpenAPI.
 * Any other `SessionLifecycle.kind` is treated as unknown and surfaced as an
 * inspectable error in the transcript.
 */
const ROUTINE_SESSION_LIFECYCLE_KINDS = new Set(["created"]);

export function singleLine(raw: string): string {
  return raw.replace(/\s*\n+\s*/g, " ⏎ ");
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/**
 * Real history-loss warnings emitted by pt-client's reducer with
 * `marker_type: "system_notice"` that must stay visible in the main transcript.
 */
export function isHistoryLossNotice(item: LifecycleMarker): boolean {
  if (item.notice_kind != null) {
    return item.notice_kind === "history_warning";
  }
  if (HISTORY_LOSS_NOTICE_IDS.has(item.id)) return true;
  const rec = asPlainRecord(item.detail);
  if (rec) {
    const kind = rec.kind;
    if (typeof kind === "string" && HISTORY_LOSS_NOTICE_KINDS.has(kind)) {
      return true;
    }
  }
  return false;
}

/**
 * Blocking or errored hook notices emitted by pt-client's reducer with
 * `marker_type: "system_notice"` that must stay visible in the main transcript.
 */
export function isHookWarningNotice(item: LifecycleMarker): boolean {
  if (item.notice_kind != null) {
    return item.notice_kind === "hook_warning";
  }
  const rec = asPlainRecord(item.detail);
  return rec?.kind === "hook_warning";
}

function isKnownRoutineSessionLifecycle(item: LifecycleMarker): boolean {
  if (item.notice_kind != null && item.notice_kind !== "session_lifecycle") {
    return false;
  }
  const rec = asPlainRecord(item.detail);
  if (!rec) return false;
  if (
    typeof rec.kind !== "string" ||
    !ROUTINE_SESSION_LIFECYCLE_KINDS.has(rec.kind)
  ) {
    return false;
  }
  if (
    rec.text !== undefined &&
    rec.text !== null &&
    typeof rec.text !== "string"
  ) {
    return false;
  }
  if (
    rec.session_id !== undefined &&
    rec.session_id !== null &&
    typeof rec.session_id !== "string"
  ) {
    return false;
  }
  return true;
}

function isKnownRoutineSystemReminder(item: LifecycleMarker): boolean {
  if (item.notice_kind != null && item.notice_kind !== "system_reminder") {
    return false;
  }
  const rec = asPlainRecord(item.detail);
  if (!rec) return false;
  if (rec.kind !== undefined) return false;
  if (typeof rec.reason !== "string" || rec.reason.trim().length === 0) {
    return false;
  }
  if (typeof rec.body !== "string") {
    return false;
  }
  if (
    rec.slug !== undefined &&
    rec.slug !== null &&
    typeof rec.slug !== "string"
  ) {
    return false;
  }
  return true;
}

/**
 * Positively allowlists known routine harness-injected `system_notice` markers
 * (`SystemReminder` and known `SessionLifecycle` kinds) that can be relocated
 * from the main transcript into Session Info.
 *
 * Unknown lifecycle kinds and malformed notice payloads return `false` so they
 * remain visible in the transcript as inspectable errors.
 */
export function isRoutineSystemNotice(item: TranscriptItem): boolean {
  if (
    item.kind !== "lifecycle_marker" ||
    item.marker_type !== "system_notice"
  ) {
    return false;
  }
  if (isHistoryLossNotice(item) || isHookWarningNotice(item)) return false;
  if (item.notice_kind === "unknown_lifecycle") return false;
  return (
    isKnownRoutineSessionLifecycle(item) || isKnownRoutineSystemReminder(item)
  );
}

/**
 * Unrecognized lifecycle kinds or malformed `system_notice` markers that are
 * neither routine harness notices nor known warning notices.
 */
export function isUnexpectedSystemNotice(
  item: TranscriptItem,
): item is LifecycleMarker {
  return (
    item.kind === "lifecycle_marker" &&
    item.marker_type === "system_notice" &&
    !isHistoryLossNotice(item) &&
    !isHookWarningNotice(item) &&
    !isRoutineSystemNotice(item)
  );
}

export function formatUnexpectedSystemNoticeLabel(
  item: LifecycleMarker,
): string {
  const trimmed = item.label.trim();
  if (/^(?:Unrecognized|Malformed|Unexpected)\b/i.test(trimmed)) {
    return trimmed;
  }
  const rec = asPlainRecord(item.detail);
  if (
    item.notice_kind === "unknown_lifecycle" ||
    (rec && typeof rec.kind === "string" && rec.kind.trim().length > 0)
  ) {
    const suffix =
      trimmed || (rec && typeof rec.kind === "string" ? rec.kind.trim() : "");
    return suffix
      ? `Unrecognized session lifecycle notice: ${suffix}`
      : "Unrecognized session lifecycle notice";
  }
  return trimmed
    ? `Malformed system notice: ${trimmed}`
    : "Malformed system notice";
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
