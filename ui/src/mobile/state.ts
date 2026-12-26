// Pure, DOM-free state helpers for the phone PWA. Everything here is unit
// tested in state.test.ts; components stay thin wrappers around it.
import type {
  AskUserQuestionItemWire,
  BridgeEvent,
  DeterministicActivityGroup,
  JobSummary,
  PendingInterrogative,
  SessionSummary,
  TodoEntry,
  TranscriptItem,
  UpdateStateSnapshot,
} from "../bridge-contract";
import { formatError, formatErrorDetails } from "../formatError";
import type { Session } from "../model";

// ─── Sessions list ──────────────────────────────────────────────────────────

export type Filter = "all" | "waiting" | "running" | "unread" | "failed";
export const FILTERS: { id: Filter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "waiting", label: "Waiting" },
  { id: "running", label: "Running" },
  { id: "unread", label: "Unread" },
  { id: "failed", label: "Failed" },
];

export type RowState =
  | "permission"
  | "interview"
  | "waiting"
  | "running"
  | "failed"
  | "unread"
  | "draft"
  | "idle";

export interface RowInfo {
  session: Session;
  state: RowState;
  detail: string;
}

export function rowState(
  s: Session,
  summary?: SessionSummary,
  hasDraft = false,
): RowState {
  const waiting = summary?.activity?.waiting_interrogative;
  if (waiting) {
    if (waiting.kind === "permission") return "permission";
    if (waiting.kind === "ask_user_question") return "interview";
    return "waiting";
  }
  if (s.waiting) return "waiting";
  if (s.launching || s.turnInFlight) return "running";
  if (s.unreadError || (s.error && !s.isDraft)) return "failed";
  if (s.unread) return "unread";
  if (s.isDraft || hasDraft) return "draft";
  return "idle";
}

export function rowDetail(
  s: Session,
  summary?: SessionSummary,
  draftText = "",
): string {
  const waiting = summary?.activity?.waiting_interrogative;
  if (waiting?.summary) return oneLine(waiting.summary);
  if (s.error && !s.isDraft) return oneLine(s.error);
  if (draftText.trim()) return oneLine(draftText);
  if (s.latestFyi) return oneLine(s.latestFyi);
  return "";
}

export function oneLine(text: string, max = 120): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

export function isWaiting(state: RowState) {
  return state === "permission" || state === "interview" || state === "waiting";
}

export function matchesFilter(row: RowInfo, f: Filter): boolean {
  switch (f) {
    case "all":
      return true;
    case "waiting":
      return isWaiting(row.state);
    case "running":
      return row.state === "running" || !!row.session.hasActiveJobs;
    case "unread":
      return !!row.session.unread || !!row.session.unreadError;
    case "failed":
      return row.state === "failed";
  }
}

export function filterCounts(rows: RowInfo[]): Record<Filter, number> {
  const out = { all: 0, waiting: 0, running: 0, unread: 0, failed: 0 };
  for (const r of rows)
    for (const f of FILTERS) if (matchesFilter(r, f.id)) out[f.id] += 1;
  return out;
}

/** The "Needs you" card shows at most two blockers; "See all" opens Waiting. */
export function needsYou(rows: RowInfo[], limit = 2) {
  const waiting = rows.filter((r) => isWaiting(r.state));
  waiting.sort(
    (a, b) => recencyMs(b.session) - recencyMs(a.session) ||
      a.session.id.localeCompare(b.session.id),
  );
  return { total: waiting.length, shown: waiting.slice(0, limit) };
}

export function recencyMs(s: Session): number {
  return s.isDraft
    ? (s.createdAtMs ?? 0)
    : (s.lastActiveAtMs ?? s.lastUserPromptAtMs ?? s.startedAtMs ?? 0);
}

export function liveSummary(rows: RowInfo[], hostCount: number): string {
  const waiting = rows.filter((r) => isWaiting(r.state)).length;
  const running = rows.filter((r) => r.state === "running").length;
  return `${waiting} waiting · ${running} running · ${hostCount} ${
    hostCount === 1 ? "host" : "hosts"
  }`;
}

export function hostCount(rows: Session[], hostIds: string[] = []): number {
  const set = new Set(hostIds);
  for (const s of rows) set.add(s.hostId || "local");
  return set.size;
}

export function projectKey(s: Pick<Session, "hostId" | "projectPath" | "project">) {
  const path = (s.projectPath || s.project || "").replace(/\/+$/, "") || "/";
  return (s.hostId || "local") + "\0" + path;
}

// ─── Swipe-to-archive state machine ─────────────────────────────────────────

export interface SwipeState {
  openId: string | null;
  armedId: string | null;
}
export type SwipeAction =
  | { type: "open"; id: string }
  | { type: "close" }
  | { type: "press"; id: string };

/** First press arms "Confirm"; only a second press on the same row archives. */
export function swipeReduce(
  state: SwipeState,
  action: SwipeAction,
): { state: SwipeState; archive?: string } {
  switch (action.type) {
    case "open":
      return { state: { openId: action.id, armedId: null } };
    case "close":
      return { state: { openId: null, armedId: null } };
    case "press":
      if (state.openId !== action.id) return { state };
      if (state.armedId === action.id)
        return { state: { openId: null, armedId: null }, archive: action.id };
      return { state: { openId: action.id, armedId: action.id } };
  }
}

/** Two-step confirmation inside the thread's ⋯ → Manage session → Archive…. */
export function archiveConfirmStep(step: 0 | 1): { step: 0 | 1; archive: boolean } {
  return step === 0 ? { step: 1, archive: false } : { step: 1, archive: true };
}

export function archiveRiskText(title: string, risk: string[] = []): string {
  const work = risk.filter(Boolean);
  const clause = work.length ? `, interrupting ${joinAnd(work)}` : "";
  return `Stops the daemon for ${title}${clause}. History stays.`;
}

function joinAnd(items: string[]) {
  if (items.length <= 1) return items.join("");
  return items.slice(0, -1).join(", ") + " and " + items.at(-1);
}

// ─── Navigation stack ───────────────────────────────────────────────────────

export type Screen =
  | { kind: "sessions" }
  | { kind: "thread"; id: string }
  | { kind: "interview"; id: string; requestId: string }
  | { kind: "context"; id: string; requestId: string; question: number }
  | { kind: "artifact"; id: string; path: string; title: string };

export const ROOT: Screen = { kind: "sessions" };

export function push(stack: Screen[], screen: Screen): Screen[] {
  return normalizeStack([...stack, screen]);
}

export function pop(stack: Screen[]): Screen[] {
  return stack.length > 1 ? stack.slice(0, -1) : [ROOT];
}

/** Opening a session always lands on Sessions → Thread, never deeper. */
export function openThread(id: string): Screen[] {
  return [ROOT, { kind: "thread", id }];
}

export function replaceThreadId(stack: Screen[], from: string, to: string): Screen[] {
  if (from === to || !stack.some((s) => s.kind !== "sessions" && s.id === from)) return stack;
  return stack.map((s) => (s.kind !== "sessions" && s.id === from ? { ...s, id: to } : s));
}

/** Drop malformed entries and enforce the Sessions → Thread → … nesting. */
export function normalizeStack(input: unknown): Screen[] {
  if (!Array.isArray(input)) return [ROOT];
  const out: Screen[] = [ROOT];
  for (const raw of input) {
    if (!raw || typeof raw !== "object") break;
    const s = raw as Record<string, unknown>;
    const top = out[out.length - 1];
    if (s.kind === "sessions") continue;
    if (typeof s.id !== "string" || !s.id) break;
    if (s.kind === "thread" && top.kind === "sessions") {
      out.push({ kind: "thread", id: s.id });
    } else if (
      s.kind === "interview" &&
      top.kind === "thread" &&
      top.id === s.id &&
      typeof s.requestId === "string"
    ) {
      out.push({ kind: "interview", id: s.id, requestId: s.requestId });
    } else if (
      s.kind === "context" &&
      top.kind === "interview" &&
      top.id === s.id &&
      s.requestId === top.requestId &&
      typeof s.question === "number"
    ) {
      out.push({ kind: "context", id: s.id, requestId: top.requestId, question: s.question });
    } else if (
      s.kind === "artifact" &&
      top.kind === "thread" &&
      top.id === s.id &&
      typeof s.path === "string"
    ) {
      out.push({
        kind: "artifact",
        id: s.id,
        path: s.path,
        title: typeof s.title === "string" ? s.title : s.path,
      });
    } else break;
  }
  return out;
}

export function screenKey(s: Screen): string {
  switch (s.kind) {
    case "sessions":
      return "sessions";
    case "thread":
      return "thread:" + s.id;
    case "interview":
      return "interview:" + s.id + ":" + s.requestId;
    case "context":
      return "context:" + s.id + ":" + s.requestId + ":" + s.question;
    case "artifact":
      return "artifact:" + s.id + ":" + s.path;
  }
}

// ─── Persisted UI (resume) ──────────────────────────────────────────────────

export type SheetState =
  | { type: "permission"; step: "review" | "scope" }
  | { type: "controls" }
  | { type: "overview"; tab: OverviewTab }
  | { type: "thread-menu" }
  | { type: "manage" }
  | { type: "archive-confirm"; id?: string }
  | { type: "new-session" }
  | { type: "retarget" }
  | { type: "host-info" }
  | { type: "request" };
export type OverviewTab = "changes" | "jobs" | "artifacts";

export interface PersistedUi {
  stack: Screen[];
  sheet: SheetState | null;
  filter: Filter;
  scroll: Record<string, number>;
}

export const UI_STORAGE_KEY = "pt-mobile:ui";
const SHEETS = new Set([
  "permission",
  "controls",
  "overview",
  "thread-menu",
  "manage",
  "archive-confirm",
  "new-session",
  "retarget",
  "host-info",
  "request",
]);

export function defaultUi(): PersistedUi {
  return { stack: [ROOT], sheet: null, filter: "all", scroll: {} };
}

export function parseUi(raw: string | null): PersistedUi {
  if (!raw) return defaultUi();
  try {
    const v = JSON.parse(raw) as Partial<PersistedUi>;
    const sheet =
      v.sheet && typeof v.sheet === "object" && SHEETS.has((v.sheet as SheetState).type)
        ? (v.sheet as SheetState)
        : null;
    const scroll: Record<string, number> = {};
    if (v.scroll && typeof v.scroll === "object")
      for (const [k, n] of Object.entries(v.scroll))
        if (typeof n === "number" && Number.isFinite(n)) scroll[k] = n;
    return {
      stack: normalizeStack(v.stack),
      sheet,
      filter: FILTERS.some((f) => f.id === v.filter) ? (v.filter as Filter) : "all",
      scroll,
    };
  } catch {
    return defaultUi();
  }
}

export function serializeUi(ui: PersistedUi): string {
  // Keep only the last 30 scroll anchors.
  const entries = Object.entries(ui.scroll).slice(-30);
  return JSON.stringify({ ...ui, scroll: Object.fromEntries(entries) });
}

// ─── Relative times ─────────────────────────────────────────────────────────

export function shortAgo(ms: number | undefined, now: number): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  if (d === 1) return "yesterday";
  return `${d}d`;
}

export function lastUpdatedLabel(ms: number | null, now: number): string {
  if (!ms) return "never";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return new Date(ms).toLocaleDateString();
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms)) return "";
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return m ? `${m}m ${String(s).padStart(2, "0")}s` : `${s}s`;
}

// ─── Thread: turns, todos, queue, edits ─────────────────────────────────────

export type Turn = Extract<TranscriptItem, { kind: "turn" }>;

export function activeTurn(transcript: TranscriptItem[] | undefined): Turn | undefined {
  if (!transcript) return undefined;
  for (let i = transcript.length - 1; i >= 0; i--) {
    const t = transcript[i];
    if (t.kind === "turn" && t.completion.state === "in_progress") return t;
  }
  return undefined;
}

export function todoSummary(todos: TodoEntry[]) {
  const total = todos.length;
  const done = todos.filter((t) => t.status === "done").length;
  const current =
    todos.find((t) => t.status === "in_progress") ??
    todos.find((t) => t.status !== "done") ??
    todos[total - 1];
  return { total, done, current: current?.title ?? "" };
}

/** Stop interrupts; Steer interrupts and lets the queued prompt run next. */
export function runningAction(
  inFlight: boolean,
  queuedCount: number,
): "stop" | "steer" | null {
  if (!inFlight) return null;
  return queuedCount > 0 ? "steer" : "stop";
}

export interface EditedFile {
  path: string;
  add: number;
  del: number;
}

export function editedFiles(groups: DeterministicActivityGroup[]): EditedFile[] {
  const byPath = new Map<string, EditedFile>();
  for (const g of groups)
    for (const item of g.items) {
      const preview = item.diff_preview as
        | { new_path?: unknown; added_lines?: unknown; removed_lines?: unknown }
        | null
        | undefined;
      if (!preview || typeof preview.new_path !== "string") continue;
      const cur = byPath.get(preview.new_path) ?? {
        path: preview.new_path,
        add: 0,
        del: 0,
      };
      cur.add += typeof preview.added_lines === "number" ? preview.added_lines : 0;
      cur.del += typeof preview.removed_lines === "number" ? preview.removed_lines : 0;
      byPath.set(preview.new_path, cur);
    }
  return [...byPath.values()];
}

export function editedLabel(files: EditedFile[]): string {
  return `Edited ${files.length} ${files.length === 1 ? "file" : "files"}`;
}

export function activeJobs(jobs: JobSummary[]): JobSummary[] {
  return jobs.filter((j) => j.status === "running" || j.status === "queued");
}

export function turnRuleLabel(t: Turn, now: number): { text: string; tone: "" | "failed" | "live" } {
  const c = t.completion;
  if (c.state === "in_progress") {
    const steps = t.activity_groups.reduce((n, g) => n + g.items.length, 0);
    const elapsed = fmtDuration(now - (c.started_at_ms || t.started_at_ms || now));
    const parts = [steps ? `${steps} ${steps === 1 ? "step" : "steps"}` : c.phase || "Working", elapsed];
    return { text: parts.filter(Boolean).join(" · "), tone: "live" };
  }
  if (c.state === "failed")
    return { text: [fmtDuration(c.duration_ms), "Failed"].filter(Boolean).join(" · "), tone: "failed" };
  if (c.state === "cancelled")
    return { text: [fmtDuration(c.duration_ms), "Cancelled"].filter(Boolean).join(" · "), tone: "failed" };
  const ms =
    c.duration_ms ??
    (t.ended_at_ms && t.started_at_ms ? t.ended_at_ms - t.started_at_ms : null);
  return { text: ms != null ? fmtDuration(ms) : "Done", tone: "" };
}

// ─── Scroll ─────────────────────────────────────────────────────────────────

export const LIVE_EDGE_PX = 36;

export function isAtLiveEdge(
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
  threshold = LIVE_EDGE_PX,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/** Other sessions still waiting after resolving one here. */
export function nextWaiting(rows: RowInfo[], currentId: string) {
  const others = needsYou(rows, Infinity).shown.filter(
    (r) => r.session.id !== currentId,
  );
  return { count: others.length, first: others[0]?.session.id };
}

// ─── Permissions ────────────────────────────────────────────────────────────

export const PERMISSION_MODES = [
  { id: "standard", label: "Standard" },
  { id: "bypass", label: "Bypass" },
  { id: "bypass_plus", label: "Bypass+" },
  { id: "autonomous", label: "Autonomous" },
] as const;

export function isPermissiveMode(mode: string | undefined): boolean {
  return mode === "bypass" || mode === "bypass_plus" || mode === "autonomous";
}

const SCOPE_META: Record<string, { label: string; duration: string }> = {
  session: { label: "This session", duration: "Until this session ends" },
  project_local: { label: "Project (local)", duration: "Saved to local project settings" },
  project: { label: "Project (shared)", duration: "Saved to shared project settings" },
  user_local: { label: "User (local)", duration: "Saved to local user settings" },
  user: { label: "User (global)", duration: "Saved to global user settings" },
};
const DEFAULT_SCOPES = ["session", "project_local", "project", "user_local", "user"];

export interface PermissionDetails {
  tool: string;
  cwd: string;
  command: string;
  summary: string;
  rule: string;
  scopes: { target: string; label: string; duration: string }[];
  defaultScope: string;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function permissionDetails(
  req: PendingInterrogative,
  fallbackCwd = "",
): PermissionDetails {
  const payload = rec(req.payload);
  const call = rec(payload.permission_tool_call);
  const input = call.input;
  const inputRec = rec(input);
  const rule = rec(payload.permission_candidate_rule);
  let command = "";
  const cmd = inputRec.command ?? inputRec.cmd ?? inputRec.script;
  if (typeof cmd === "string") command = cmd;
  else if (Array.isArray(cmd)) command = cmd.map(String).join(" ");
  else if (typeof input === "string") command = input;
  else if (Object.keys(inputRec).length) command = JSON.stringify(input, null, 2);
  const cwd =
    str(inputRec.cwd) || str(inputRec.workdir) || str(inputRec.directory) ||
    str(inputRec.path) || fallbackCwd;
  const keep = Array.isArray(rule.keep_targets)
    ? rule.keep_targets.filter((t): t is string => typeof t === "string" && !!t)
    : DEFAULT_SCOPES;
  const scopes = [...new Set(keep)].map((target) => ({
    target,
    ...(SCOPE_META[target] ?? {
      label: target.replaceAll("_", " "),
      duration: `Saved to ${target.replaceAll("_", " ")} settings`,
    }),
  }));
  const def = str(rule.default_target);
  return {
    tool: str(call.tool_name) || "tool",
    cwd,
    command,
    summary: str(payload.question) || str(req.question),
    rule: str(rule.candidate_rule_resolved_today) || str(rule.candidate_rule_raw),
    scopes,
    defaultScope: scopes.some((s) => s.target === def) ? def : (scopes[0]?.target ?? ""),
  };
}

export function firstLine(text: string): string {
  return text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
}

// ─── Interviews ─────────────────────────────────────────────────────────────

export interface InterviewAnswer {
  optionIds: string[];
  text: string;
}
export interface InterviewProgress {
  answers: Record<string, InterviewAnswer>;
  step: number;
  reviewing: boolean;
}

export function interviewQuestions(req: PendingInterrogative | undefined): AskUserQuestionItemWire[] {
  const qs = rec(req?.payload).questions;
  return Array.isArray(qs)
    ? qs.filter((q): q is AskUserQuestionItemWire => !!q && typeof q.id === "string")
    : [];
}

export function interviewStorageKey(sessionKey: string, requestId: string) {
  return `pt-mobile:interview:${sessionKey}:${requestId}`;
}

export function emptyProgress(): InterviewProgress {
  return { answers: {}, step: 0, reviewing: false };
}

export function parseProgress(raw: string | null, questionCount: number): InterviewProgress {
  if (!raw) return emptyProgress();
  try {
    const v = JSON.parse(raw) as Partial<InterviewProgress>;
    const answers: Record<string, InterviewAnswer> = {};
    for (const [k, a] of Object.entries(rec(v.answers))) {
      const r = rec(a);
      answers[k] = {
        optionIds: Array.isArray(r.optionIds) ? r.optionIds.filter((x): x is string => typeof x === "string") : [],
        text: str(r.text),
      };
    }
    const step = typeof v.step === "number" ? Math.max(0, Math.min(questionCount - 1, v.step | 0)) : 0;
    return { answers, step, reviewing: !!v.reviewing };
  } catch {
    return emptyProgress();
  }
}

export function allowsText(q: AskUserQuestionItemWire): boolean {
  return q.mode === "text" || q.allow_free_text !== false || !(q.options?.length);
}

export function isAnswered(q: AskUserQuestionItemWire, a: InterviewAnswer | undefined): boolean {
  if (!a) return false;
  return a.optionIds.length > 0 || (allowsText(q) && a.text.trim().length > 0);
}

export function selectOption(
  q: AskUserQuestionItemWire,
  a: InterviewAnswer | undefined,
  optionId: string,
): InterviewAnswer {
  const cur = a ?? { optionIds: [], text: "" };
  if (q.mode === "multi_select") {
    const has = cur.optionIds.includes(optionId);
    return {
      ...cur,
      optionIds: has ? cur.optionIds.filter((x) => x !== optionId) : [...cur.optionIds, optionId],
    };
  }
  return { ...cur, optionIds: cur.optionIds[0] === optionId ? [] : [optionId] };
}

export function answerSummary(q: AskUserQuestionItemWire, a: InterviewAnswer | undefined): string {
  if (!a) return "";
  const labels = a.optionIds
    .map((id) => q.options?.find((o) => o.id === id)?.label ?? id)
    .filter(Boolean);
  const text = a.text.trim();
  return [labels.join(", "), text].filter(Boolean).join(" — ");
}

export function buildAnswersResponse(
  questions: AskUserQuestionItemWire[],
  progress: InterviewProgress,
) {
  return {
    kind: "ask_user_question_answers" as const,
    answers: questions.map((q) => {
      const a = progress.answers[q.id] ?? { optionIds: [], text: "" };
      const text = a.text.trim();
      return {
        question_id: q.id,
        ...(a.optionIds.length ? { selected_option_ids: a.optionIds } : {}),
        free_text: text && allowsText(q) ? text : null,
      };
    }),
  };
}

export function draftAnswersText(
  questions: AskUserQuestionItemWire[],
  progress: InterviewProgress,
): string {
  return questions
    .map((q, i) => {
      const s = answerSummary(q, progress.answers[q.id]);
      return s ? `Q${i + 1}. ${q.question}\n${s}` : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/** First paragraph for the question view; the rest lives in the pushed reader. */
export function splitContext(context: string | null | undefined): {
  first: string;
  hasMore: boolean;
} {
  const text = (context ?? "").trim();
  if (!text) return { first: "", hasMore: false };
  const paras = text.split(/\n\s*\n/);
  let first = paras[0].trim();
  // Skip a leading markdown heading so the snippet is prose.
  if (/^#{1,6}\s/.test(first) && paras.length > 1) first = paras[1].trim();
  const hasMore = paras.filter((p) => p.trim()).length > 1;
  return { first, hasMore };
}

export type RequestRace = "pending" | "submitting" | "submitted" | "already_answered";

/**
 * A request missing from the live list was answered elsewhere unless this
 * client submitted it. Replacement requests have new ids and never inherit
 * local drafts.
 */
export function requestRace(
  requestId: string,
  pending: PendingInterrogative[] | undefined,
  submitted: ReadonlySet<string>,
  submitting: ReadonlySet<string> = new Set(),
): RequestRace {
  const live = !!pending?.some((r) => r.id === requestId);
  if (live) return submitting.has(requestId) ? "submitting" : "pending";
  if (submitted.has(requestId) || submitting.has(requestId)) return "submitted";
  return "already_answered";
}

export function blockerOf(pending: PendingInterrogative[] | undefined) {
  const list = pending ?? [];
  return (
    list.find((r) => r.kind === "permission") ??
    list.find((r) => r.kind === "ask_user_question") ??
    list[0]
  );
}

// ─── Drafts ─────────────────────────────────────────────────────────────────

export function draftPartsText(parts: unknown[] | undefined): string {
  if (!parts) return "";
  return parts
    .map((p) => {
      if (typeof p === "string") return p;
      const r = rec(p);
      return str(r.text) || str(r.label) || str(r.display) || str(r.path);
    })
    .join("");
}

export function combineFailedPromptText(failedText: string, currentText: string): string {
  const failed = failedText.trim();
  const current = currentText.trim();
  if (!failed) return currentText;
  if (!current) return failedText;
  if (current === failed) return currentText;
  return `${failedText.trimEnd()}\n\n${currentText.trimStart()}`;
}

// ─── Send errors ────────────────────────────────────────────────────────────

export interface SendErrorEntry {
  message: string;
  attemptId: number;
}

export type SendErrors = Readonly<Record<string, SendErrorEntry>>;

export function setSendError(
  errors: SendErrors,
  id: string,
  message: string,
  attemptId: number,
): SendErrors {
  const msg = message.trim();
  if (!msg) return clearSendError(errors, id, attemptId);
  const existing = errors[id];
  if (existing && existing.attemptId > attemptId) return errors;
  return { ...errors, [id]: { message: msg, attemptId } };
}

export function clearSendError(
  errors: SendErrors,
  id: string,
  attemptId?: number,
): SendErrors {
  const existing = errors[id];
  if (!existing) return errors;
  if (attemptId !== undefined && attemptId < existing.attemptId) return errors;
  const next = { ...errors };
  delete next[id];
  return next;
}

export function transferSendError(errors: SendErrors, fromId: string, toId: string): SendErrors {
  if (fromId === toId || !(fromId in errors)) return errors;
  const next = { ...errors };
  const entry = next[fromId];
  delete next[fromId];
  const existing = next[toId];
  if (!existing || entry.attemptId > existing.attemptId) next[toId] = entry;
  return next;
}

// ─── Host updates ───────────────────────────────────────────────────────────

export type HostUpdateBusy = "checking" | "installing" | null;

export interface HostUpdateRpc {
  (
    req:
      | { type: "get_update_state" }
      | { type: "check_for_update" }
      | { type: "install_update" }
      | { type: "commit_update_install" }
      | { type: "abort_update_install" },
  ): Promise<UpdateStateSnapshot>;
}

export interface HostUpdateControllerDeps {
  call: HostUpdateRpc;
  isConnected: () => boolean;
  onStateChange?: (state: UpdateStateSnapshot | null) => void;
  onBusyChange?: (busy: HostUpdateBusy) => void;
  onError?: (message: string | null) => void;
  onReloadPendingChange?: (pending: boolean) => void;
  onReloadErrorChange?: (message: string | null) => void;
  canAutoReload?: () => boolean;
  beforeReload?: () => void | Promise<void>;
  reloadPage?: () => void;
  reconnectRetryDelayMs?: number;
  reconnectMaxRetries?: number;
}

export interface HostUpdateController {
  getState: () => UpdateStateSnapshot | null;
  getInitialHostBuild: () => string | null;
  isReloadPending: () => boolean;
  getReloadError: () => string | null;
  bootstrap: () => Promise<UpdateStateSnapshot | null>;
  onReconnected: () => Promise<UpdateStateSnapshot | null>;
  handleBridgeEvent: (event: BridgeEvent) => void;
  handleUpdateSnapshot: (snap: UpdateStateSnapshot | null | undefined) => void;
  checkForHostUpdate: () => Promise<UpdateStateSnapshot | null>;
  installHostUpdate: () => Promise<UpdateStateSnapshot | null>;
  abortHostUpdate: () => Promise<UpdateStateSnapshot | null>;
  reloadNow: () => void;
  dispose: () => void;
}

export function hostBuildKey(
  snap: Pick<UpdateStateSnapshot, "current_version" | "commit_sha">,
): string {
  return `${snap.current_version}:${snap.commit_sha ?? ""}`;
}

export function formatHostVersion(
  snap: Pick<UpdateStateSnapshot, "current_version" | "commit_sha">,
): string {
  const raw = snap.current_version.trim();
  const ver = raw ? (raw.startsWith("v") ? raw : `v${raw}`) : "";
  const sha = snap.commit_sha?.trim().slice(0, 7) ?? "";
  if (ver && sha) return `${ver} (${sha})`;
  return ver || sha;
}

export function shouldApplyHostUpdate(
  current: UpdateStateSnapshot | null,
  next: UpdateStateSnapshot,
): boolean {
  if (!current) return true;
  // A host restart onto a different build resets state_revision.
  if (hostBuildKey(current) !== hostBuildKey(next)) return true;
  const curRev = current.state_revision;
  const nextRev = next.state_revision;
  const hasCur = typeof curRev === "number" && Number.isFinite(curRev) && curRev > 0;
  const hasNext = typeof nextRev === "number" && Number.isFinite(nextRev) && nextRev > 0;
  if (hasCur && hasNext) return nextRev > curRev;
  if (hasCur && !hasNext) return false;
  return true;
}

export function isRemoteForbiddenError(err: unknown): boolean {
  if (err && typeof err === "object" && (err as { code?: unknown }).code === "remote_forbidden") {
    return true;
  }
  return formatErrorDetails(err, "").code === "remote_forbidden";
}

export function createHostUpdateController(
  deps: HostUpdateControllerDeps,
): HostUpdateController {
  const reconnectRetryDelayMs = deps.reconnectRetryDelayMs ?? 1500;
  const reconnectMaxRetries = deps.reconnectMaxRetries ?? 2;

  let state: UpdateStateSnapshot | null = null;
  let initialHostBuild: string | null = null;
  let busy: HostUpdateBusy = null;
  let lastError: string | null = null;
  let initiatedInstall = false;
  let lastCommittedRevision: number | null = null;
  let commitGeneration = 0;
  let commitPhase: "idle" | "draining" | "committing" = "idle";
  let reloading = false;
  let reloadPending = false;
  let reloadError: string | null = null;
  let pendingReconnectCheck = false;
  let reconnectEpoch = 0;
  let reconnectRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearReconnectRetry = () => {
    if (reconnectRetryTimer !== null) {
      clearTimeout(reconnectRetryTimer);
      reconnectRetryTimer = null;
    }
  };

  const setBusy = (next: HostUpdateBusy) => {
    if (busy === next) return;
    busy = next;
    deps.onBusyChange?.(busy);
  };

  const setState = (next: UpdateStateSnapshot | null) => {
    state = next;
    deps.onStateChange?.(state);
  };

  const setReloadPending = (next: boolean) => {
    if (reloadPending === next) return;
    reloadPending = next;
    deps.onReloadPendingChange?.(reloadPending);
  };

  const setReloadError = (next: string | null) => {
    if (reloadError === next) return;
    reloadError = next;
    deps.onReloadErrorChange?.(reloadError);
  };

  const setError = (next: string | null) => {
    if (lastError === next) return;
    lastError = next;
    deps.onError?.(lastError);
  };

  const invalidateCommit = () => {
    commitGeneration += 1;
    commitPhase = "idle";
    if (busy === "installing") {
      setBusy(null);
    }
  };

  const isBuildMismatched = () =>
    initialHostBuild !== null && state !== null && hostBuildKey(state) !== initialHostBuild;

  const triggerReload = () => {
    if (disposed || reloading) return;
    if (!isBuildMismatched()) {
      setReloadPending(false);
      setReloadError(null);
      return;
    }
    if (!deps.isConnected()) {
      setReloadPending(true);
      return;
    }
    if (deps.canAutoReload && !deps.canAutoReload()) {
      setReloadPending(true);
      return;
    }
    reloading = true;
    setReloadPending(false);
    setReloadError(null);
    const finishReload = () => {
      if (disposed) {
        reloading = false;
        return;
      }
      if (!isBuildMismatched()) {
        reloading = false;
        setReloadPending(false);
        return;
      }
      if (!deps.isConnected() || (deps.canAutoReload && !deps.canAutoReload())) {
        reloading = false;
        setReloadPending(true);
        return;
      }
      const reload =
        deps.reloadPage ??
        (() => {
          if (typeof window !== "undefined") window.location.reload();
        });
      reload();
    };
    const failReload = (err: unknown) => {
      reloading = false;
      setReloadPending(true);
      setReloadError(formatError(err, "Couldn't save local changes before reloading."));
    };
    try {
      const res = deps.beforeReload?.();
      if (res && typeof (res as Promise<void>).then === "function") {
        void (res as Promise<void>).then(finishReload, failReload);
        return;
      }
    } catch (err) {
      failReload(err);
      return;
    }
    finishReload();
  };

  const runCommitInstall = async (
    expectedRevision: number | null,
    isAuto: boolean,
  ): Promise<UpdateStateSnapshot | null> => {
    if (disposed || !deps.isConnected() || busy !== null || commitPhase !== "idle") return state;
    if (state?.status !== "ready_to_install") return state;
    const gen = ++commitGeneration;
    commitPhase = "draining";
    setBusy("installing");
    setError(null);
    if (expectedRevision !== null) {
      lastCommittedRevision = expectedRevision;
    }
    try {
      await deps.beforeReload?.();
      if (
        disposed ||
        gen !== commitGeneration ||
        !deps.isConnected() ||
        state?.status !== "ready_to_install" ||
        (isAuto && !initiatedInstall)
      ) {
        if (gen === commitGeneration) {
          lastCommittedRevision = null;
          if (isAuto) initiatedInstall = false;
        }
        return state;
      }
      commitPhase = "committing";
      const committed = await deps.call({ type: "commit_update_install" });
      if (!disposed && gen === commitGeneration) {
        applySnapshot(committed, false);
      }
      return state;
    } catch (err) {
      if (!disposed && gen === commitGeneration) {
        lastCommittedRevision = null;
        initiatedInstall = false;
        if (isRemoteForbiddenError(err)) {
          setState(null);
          setError(null);
        } else {
          setError(formatError(err, "Couldn't restart host for update."));
        }
      }
      return state;
    } finally {
      if (gen === commitGeneration) {
        commitPhase = "idle";
        setBusy(null);
      }
    }
  };

  const applySnapshot = (
    snap: UpdateStateSnapshot | null | undefined,
    fromReconnect: boolean,
  ): boolean => {
    if (disposed || !snap || typeof snap.status !== "string") return false;
    const authoritative = fromReconnect || pendingReconnectCheck;
    const build = hostBuildKey(snap);
    if (authoritative) {
      pendingReconnectCheck = false;
      clearReconnectRetry();
    }
    if (initialHostBuild === null) {
      initialHostBuild = build;
    } else if (build !== initialHostBuild) {
      setState(snap);
      setError(null);
      triggerReload();
      return true;
    }
    // Authoritative reconnect snapshot overrides stale pre-restart state_revision even on same-build restarts.
    if (!authoritative && !shouldApplyHostUpdate(state, snap)) return false;
    if (authoritative) {
      invalidateCommit();
      lastCommittedRevision = null;
      if (
        snap.status !== "downloading" &&
        snap.status !== "ready_to_install" &&
        snap.status !== "installing"
      ) {
        initiatedInstall = false;
      }
    }
    setState(snap);
    setError(null);
    if (snap.status === "error") {
      initiatedInstall = false;
    }
    if (snap.status === "ready_to_install" && initiatedInstall) {
      const rev =
        typeof snap.state_revision === "number" && snap.state_revision > 0
          ? snap.state_revision
          : -1;
      if (
        lastCommittedRevision !== rev &&
        deps.isConnected() &&
        busy === null &&
        commitPhase === "idle"
      ) {
        void runCommitInstall(rev, true);
      }
    }
    return true;
  };

  const fetchState = async (
    fromReconnect: boolean,
    epoch = reconnectEpoch,
    attempt = 0,
  ): Promise<UpdateStateSnapshot | null> => {
    try {
      const snap = await deps.call({ type: "get_update_state" });
      if (disposed || (fromReconnect && epoch !== reconnectEpoch)) return state;
      applySnapshot(snap, fromReconnect);
      return state;
    } catch (err) {
      if (disposed || (fromReconnect && epoch !== reconnectEpoch)) return state;
      if (isRemoteForbiddenError(err)) {
        pendingReconnectCheck = false;
        clearReconnectRetry();
        setState(null);
        setError(null);
        return state;
      }
      if (fromReconnect && pendingReconnectCheck) {
        setError(formatError(err, "Couldn't refresh host update status."));
        if (attempt < reconnectMaxRetries && deps.isConnected()) {
          clearReconnectRetry();
          reconnectRetryTimer = setTimeout(() => {
            reconnectRetryTimer = null;
            if (disposed || epoch !== reconnectEpoch || !pendingReconnectCheck || !deps.isConnected()) {
              return;
            }
            void fetchState(true, epoch, attempt + 1);
          }, reconnectRetryDelayMs);
        }
      }
      return state;
    }
  };

  return {
    getState: () => state,
    getInitialHostBuild: () => initialHostBuild,
    isReloadPending: () => reloadPending,
    getReloadError: () => reloadError,
    bootstrap: () => fetchState(false),
    onReconnected: () => {
      clearReconnectRetry();
      const epoch = ++reconnectEpoch;
      pendingReconnectCheck = true;
      invalidateCommit();
      return fetchState(true, epoch, 0);
    },
    handleBridgeEvent: (event) => {
      if (event.type === "update_state_changed") {
        applySnapshot(event.state, false);
      }
    },
    handleUpdateSnapshot: (snap) => {
      applySnapshot(snap, false);
    },
    reloadNow: () => {
      triggerReload();
    },
    dispose: () => {
      disposed = true;
      clearReconnectRetry();
      reconnectEpoch += 1;
      commitGeneration += 1;
    },
    checkForHostUpdate: async () => {
      if (disposed || !deps.isConnected() || busy !== null) return state;
      const st = state?.status;
      if (
        st === "checking" ||
        st === "downloading" ||
        st === "ready_to_install" ||
        st === "installing" ||
        st === "disabled"
      ) {
        return state;
      }
      setBusy("checking");
      setError(null);
      try {
        const snap = await deps.call({ type: "check_for_update" });
        applySnapshot(snap, false);
        return state;
      } catch (err) {
        if (isRemoteForbiddenError(err)) {
          setState(null);
          setError(null);
        } else {
          setError(formatError(err, "Couldn't check for updates."));
        }
        return state;
      } finally {
        setBusy(null);
      }
    },
    installHostUpdate: async () => {
      if (disposed || !deps.isConnected() || busy !== null || commitPhase !== "idle") return state;
      const st = state?.status;
      if (
        st === "downloading" ||
        st === "installing" ||
        st === "disabled" ||
        st === "checking"
      ) {
        return state;
      }
      if (st === "ready_to_install") {
        const rev =
          typeof state?.state_revision === "number" && state.state_revision > 0
            ? state.state_revision
            : -1;
        initiatedInstall = true;
        return runCommitInstall(rev, false);
      }
      const gen = ++commitGeneration;
      setBusy("installing");
      initiatedInstall = true;
      setError(null);
      try {
        await deps.beforeReload?.();
        if (disposed || gen !== commitGeneration || !deps.isConnected()) {
          return state;
        }
        const snap = await deps.call({ type: "install_update" });
        if (!disposed && gen === commitGeneration) {
          setBusy(null);
          applySnapshot(snap, false);
        }
        return state;
      } catch (err) {
        if (!disposed && gen === commitGeneration) {
          initiatedInstall = false;
          if (isRemoteForbiddenError(err)) {
            setState(null);
            setError(null);
          } else {
            setError(formatError(err, "Update failed."));
          }
        }
        return state;
      } finally {
        if (gen === commitGeneration && commitPhase === "idle") {
          setBusy(null);
        }
      }
    },
    abortHostUpdate: async () => {
      if (disposed || !deps.isConnected()) return state;
      if (busy !== null && commitPhase !== "draining") return state;
      if (state?.status !== "ready_to_install") return state;
      const gen = ++commitGeneration;
      commitPhase = "idle";
      setBusy("installing");
      initiatedInstall = false;
      lastCommittedRevision = null;
      setError(null);
      try {
        const snap = await deps.call({ type: "abort_update_install" });
        if (!disposed && gen === commitGeneration) {
          applySnapshot(snap, false);
        }
        return state;
      } catch (err) {
        if (!disposed && gen === commitGeneration) {
          if (isRemoteForbiddenError(err)) {
            setState(null);
            setError(null);
          } else {
            setError(formatError(err, "Couldn't cancel staged update."));
          }
        }
        return state;
      } finally {
        if (gen === commitGeneration) {
          setBusy(null);
        }
      }
    },
  };
}

export interface HostUpdateActionView {
  kind: "check" | "install" | "status";
  label: string;
  disabled: boolean;
  tone?: "primary";
}

export interface HostUpdateView {
  version: string;
  action: HostUpdateActionView | null;
  secondaryAction: { kind: "abort"; label: string; disabled: boolean } | null;
  error: string;
}

export function hostUpdateView(
  snap: UpdateStateSnapshot,
  busy: HostUpdateBusy = null,
  localError: string | null = null,
): HostUpdateView {
  const version = formatHostVersion(snap);
  const trimmedLocalError = localError?.trim() ?? "";
  if (snap.status === "disabled") {
    return { version, action: null, secondaryAction: null, error: trimmedLocalError };
  }
  if (busy === "installing" || snap.status === "installing") {
    return {
      version,
      action: { kind: "status", label: "Installing…", disabled: true },
      secondaryAction: null,
      error: trimmedLocalError,
    };
  }
  if (snap.status === "ready_to_install") {
    return {
      version,
      action: {
        kind: "install",
        label: "Restart to update",
        disabled: false,
        tone: "primary",
      },
      secondaryAction: { kind: "abort", label: "Cancel", disabled: false },
      error: trimmedLocalError || (snap.error ?? "").trim(),
    };
  }
  if (snap.status === "downloading") {
    const pct = snap.progress_percent;
    const label =
      typeof pct === "number" && Number.isFinite(pct)
        ? `Downloading ${Math.round(pct)}%…`
        : "Downloading…";
    return {
      version,
      action: { kind: "status", label, disabled: true },
      secondaryAction: null,
      error: trimmedLocalError,
    };
  }
  if (busy === "checking" || snap.status === "checking") {
    return {
      version,
      action: { kind: "status", label: "Checking…", disabled: true },
      secondaryAction: null,
      error: trimmedLocalError,
    };
  }
  if (snap.status === "available") {
    const target = snap.target_version?.trim();
    const targetLabel = target
      ? `Update to ${target.startsWith("v") ? target : `v${target}`}`
      : "Install update";
    return {
      version,
      action: { kind: "install", label: targetLabel, disabled: false, tone: "primary" },
      secondaryAction: null,
      error: trimmedLocalError,
    };
  }
  const error =
    snap.status === "error"
      ? (snap.error?.trim() || trimmedLocalError || "Update check failed.")
      : trimmedLocalError;
  return {
    version,
    action: { kind: "check", label: "Check for updates", disabled: false },
    secondaryAction: null,
    error,
  };
}

export interface HostReloadView {
  visible: boolean;
  message: string;
  actionLabel: string;
  disabled: boolean;
  error: string;
}

export function hostReloadView(
  reloadPending: boolean,
  reloadError: string | null,
  offline: boolean,
): HostReloadView {
  const error = (reloadError ?? "").trim();
  return {
    visible: reloadPending || error.length > 0,
    message: error ? "Couldn't reload yet." : "Host updated.",
    actionLabel: error ? "Retry" : "Reload",
    disabled: offline,
    error,
  };
}
