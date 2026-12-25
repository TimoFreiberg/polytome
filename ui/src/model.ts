import type {
  ClientStoreSnapshot,
  ConfigWatcherStatus,
  HistoricalSessionEntry,
  HostSummary,
  NotificationSound,
  ProjectCandidateEntry,
  SessionReloadStatus,
  SessionViewSnapshot,
  StorePersistenceWarning,
  StoreRecoveryWarning,
  ThemeCatalogEntry,
  UpdateStateSnapshot,
} from "./bridge-contract";
import type { BridgeConnectionState } from "./transport";
import type {
  FsCatalogResponse,
  SearchConversationsResponse,
} from "./responses";

export type LoadOlderHistoryStatus = "loaded" | "exhausted" | "stale" | "error";

export type PaneKind =
  | "conversation"
  | "job"
  | "agent"
  | "artifact"
  | "diff"
  | "plan"
  | "surface"
  | "todos"
  | "file"
  | "terminal"
  | "session_info"
  | "details";
export type Pane = {
  id: string;
  kind: PaneKind;
  title: string;
  body?: string;
  status?: string;
};
export const conversation: Pane = {
  id: "chat",
  kind: "conversation",
  title: "Conversation",
};
export type DraftDestination = {
  hostId: string;
  hostLabel: string;
  projectPath: string;
  projectName: string;
};
export type Session = {
  id: string;
  sessionId?: string;
  title: string;
  project: string;
  projectPath?: string;
  host: string;
  hostId?: string;
  isDraft?: boolean;
  launching?: boolean;
  running: boolean;
  disconnected?: boolean;
  starred?: boolean;
  waiting?: boolean;
  busy?: boolean;
  turnInFlight?: boolean;
  hasActiveJobs?: boolean;
  requiresArchiveConfirm?: boolean;
  risk?: string[];
  unread?: boolean;
  unreadError?: boolean;
  manualUnread?: boolean;
  readRevision?: number;
  readPending?: boolean;
  error?: string;
  warmUntil?: number;
  lastUserPromptAtMs?: number;
  startedAtMs?: number;
  createdAtMs?: number;
  lastActiveAtMs?: number;
  latestFyi?: string;
  reloadStatus?: SessionReloadStatus | null;
  mcpError?: boolean;
  harnessType?: string | null;
  attachments: Pane[];
  prompt?: string;
  answer?: string;
  model?: string;
  facet?: string;
};
export type SshHostInput = {
  alias: string;
  polytoken_bin?: string;
  data_path?: string;
};
export type ClientStoreNamespace =
  | "prompt_drafts"
  | "interview_drafts"
  | "dirty_buffers"
  | "comment_drafts"
  | "view_strips"
  | "workbench_tabs";
export type ArchiveOutcome = "stopping" | "stopped" | "restored";
export type ArchiveSettledEvent =
  | { id: string; status: "stopped"; undoToken: string }
  | { id: string; status: "failed"; detail: string }
  | { id: string; status: "restored" };
export interface Client {
  sessions: () => Session[];
  archive: (id: string, confirmed: boolean) => Promise<ArchiveOutcome>;
  restore: (id: string) => Promise<void>;
  onArchiveSettled?: (cb: (event: ArchiveSettledEvent) => void) => void;
  archived: () => Session[];
  start: (path: string, host: string) => Promise<string>;
  createDraft?: (dest: DraftDestination) => string;
  retargetDraft?: (draftId: string, dest: DraftDestination) => boolean;
  pruneEmptyDraft?: (draftId: string) => void;
  onDraftPromoted?: (cb: (draftId: string, realId: string) => void) => void;
  projects?: () => Promise<{
    projects: ProjectCandidateEntry[];
    roots: string[];
  }>;
  pickFolder?: () => Promise<string | null>;
  saveProjectRoots?: (roots: string[]) => Promise<void>;
  pinnedSessionOrder?: () => string[];
  setPinnedSessionOrder?: (ids: string[]) => Promise<void>;
  pinnedProjects?: () => string[];
  setPinnedProjects?: (projects: string[]) => Promise<void>;
  toggleStar?: (id: string) => Promise<boolean>;
  setUnread?: (id: string, unread: boolean) => Promise<void>;
  clearSessionNotifications?: (id: string) => Promise<void>;
  previewNotificationSound?: (sound: NotificationSound) => Promise<void>;
  setDirtyBufferCount?: (count: number) => Promise<void>;
  ackQuitProbe?: (
    probeGen?: number,
  ) => Promise<{ acknowledged: boolean; probe_gen: number }>;
  confirmQuit?: (opts?: {
    shouldAbort?: () => boolean;
    flushTimeoutMs?: number;
    probeGen?: number;
    ignorePersistenceFailures?: boolean;
    ignoreEditorRecoveryFailures?: boolean;
    retryFailedWrites?: boolean;
    onPersistenceDrained?: () => void;
  }) => Promise<void>;
  drainPersistenceForExit?: (opts?: {
    flushTimeoutMs?: number;
    retryFailedWrites?: boolean;
  }) => Promise<void>;
  updateState?: () => UpdateStateSnapshot | null;
  getUpdateState?: () => Promise<UpdateStateSnapshot>;
  checkForUpdate?: () => Promise<UpdateStateSnapshot>;
  installUpdate?: () => Promise<UpdateStateSnapshot>;
  commitUpdateInstall?: () => Promise<UpdateStateSnapshot>;
  abortUpdateInstall?: (reason?: string) => Promise<UpdateStateSnapshot>;
  hideWindow?: () => Promise<void>;
  syncMenuAccelerators?: (accelerators: Record<string, string>) => Promise<void>;
  rename?: (id: string, title: string) => Promise<void>;
  reloadDaemon?: (id: string) => Promise<void>;
  checkLocalPath?: (path: string) => Promise<boolean>;
  revealInFinder?: (path: string) => Promise<void>;
  onNotificationFocus?: (cb: (sessionId: string) => void) => void;
  onMenuAction?: (cb: (action: string, probeGen?: number) => void) => void;
  history?: (query: string) => Promise<HistoricalSessionEntry[]>;
  fsCatalog?: (
    session: Session,
    maxEntries?: number,
  ) => Promise<FsCatalogResponse>;
  searchConversations?: (
    query: string,
    limit?: number,
    requestStream?: string,
  ) => Promise<SearchConversationsResponse>;
  resume?: (host_id: string, session_id: string) => Promise<string>;
  hosts?: () => HostSummary[];
  bridgeState?: () => BridgeConnectionState;
  failure?: () => string;
  reconnectNow?: () => void;
  reconnectHost?: (hostId: string) => Promise<void>;
  installSshHelper?: (hostId: string) => Promise<void>;
  recheckSshHelper?: (hostId: string) => Promise<void>;
  view?: (id: string) => SessionViewSnapshot | undefined;
  isSubscriptionReady?: (id: string) => boolean;
  loadOlderHistory?: (id: string) => Promise<LoadOlderHistoryStatus>;
  olderHistoryLoading?: (id: string) => boolean;
  olderHistoryError?: (id: string) => string;
  configWatcherStatus?: () => ConfigWatcherStatus | null;
  storeRecoveryWarnings?: () => StoreRecoveryWarning[];
  storePersistenceWarnings?: () => StorePersistenceWarning[];
  configure?: (
    hosts: SshHostInput[],
    opts?: { writeId?: number },
  ) => Promise<void>;
  themes?: () => ThemeCatalogEntry[];
  configuredTheme?: () => {
    id: string;
    variant: "auto" | "dark" | "light";
  };
  putStore?: (
    namespace: ClientStoreNamespace,
    key: string,
    value: unknown | null,
  ) => Promise<void>;
  savePrefs?: (
    preferences: Partial<ClientStoreSnapshot["preferences"]>,
  ) => Promise<void>;
  cancelPrefWrite?: (
    field: keyof ClientStoreSnapshot["preferences"],
    writeId: number,
  ) => void;
  preferences?: () => ClientStoreSnapshot["preferences"];
}
export function isScratchProject(path?: string, name?: string): boolean {
  const clean = (path ?? "").trim().replace(/\/+$/, "");
  const lowerPath = clean.toLowerCase();
  const lowerName = (name ?? "").trim().toLowerCase();
  if (!clean && (!lowerName || lowerName === "scratch")) return true;
  return (
    lowerPath.endsWith("/.gemini/antigravity/scratch") ||
    lowerPath.endsWith("/antigravity/scratch") ||
    (lowerName === "scratch" &&
      (!clean ||
        lowerPath.includes("/.gemini/") ||
        lowerPath.startsWith("/tmp/") ||
        lowerPath.startsWith("/private/tmp/")))
  );
}
export const CLIPBOARD_FAILURE_MESSAGE = "Couldn't copy to clipboard";

let clipboardNoticeEl: HTMLDivElement | null = null;
let clipboardNoticeTimer: number | undefined;
let clipboardFailureListener: ((message: string) => void) | null = null;

export function setClipboardFailureListener(
  listener: ((message: string) => void) | null,
): void {
  clipboardFailureListener = listener;
}

export function notifyClipboardFailure(
  message = CLIPBOARD_FAILURE_MESSAGE,
): void {
  if (clipboardFailureListener) {
    clipboardFailureListener(message);
    return;
  }
  if (typeof document === "undefined" || !document.body) return;
  if (!clipboardNoticeEl || !clipboardNoticeEl.isConnected) {
    clipboardNoticeEl = document.createElement("div");
    clipboardNoticeEl.className = "toast clipboard-notice";
    clipboardNoticeEl.setAttribute("role", "status");
    clipboardNoticeEl.setAttribute("aria-live", "polite");
    clipboardNoticeEl.setAttribute("data-clipboard-notice", "true");
    document.body.append(clipboardNoticeEl);
  }
  clipboardNoticeEl.textContent = message;
  clipboardNoticeEl.hidden = false;
  if (clipboardNoticeTimer !== undefined) {
    window.clearTimeout(clipboardNoticeTimer);
  }
  clipboardNoticeTimer = window.setTimeout(() => {
    clipboardNoticeTimer = undefined;
    if (clipboardNoticeEl) {
      clipboardNoticeEl.remove();
      clipboardNoticeEl = null;
    }
  }, 4000);
}

export async function copyTextWithNotice(
  text: string,
  failureMessage = CLIPBOARD_FAILURE_MESSAGE,
): Promise<boolean> {
  const ok = await writeClipboard(text);
  if (!ok) notifyClipboardFailure(failureMessage);
  return ok;
}

export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback below.
  }
  const prevActive =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const sel = typeof getSelection === "function" ? getSelection() : null;
  const prevRange =
    sel && sel.rangeCount > 0 ? sel.getRangeAt(0).cloneRange() : null;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  ta.style.pointerEvents = "none";
  try {
    document.body.append(ta);
    ta.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    ta.remove();
    if (prevActive && prevActive.isConnected) {
      prevActive.focus();
      if (prevRange && prevActive.contains(prevRange.startContainer)) {
        const curSel = getSelection();
        curSel?.removeAllRanges();
        curSel?.addRange(prevRange);
      }
    }
  }
}
export function local<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem("pt:" + key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function persist(key: string, value: unknown) {
  try {
    localStorage.setItem("pt:" + key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}
export function isSessionTurnInFlight(x: Session): boolean {
  if (x.disconnected || x.error || x.waiting) return false;
  return x.turnInFlight !== undefined
    ? x.turnInFlight
    : !x.hasActiveJobs && !!x.busy;
}
export function isSessionWorking(x: Session): boolean {
  if (x.disconnected || x.error || x.waiting) return false;
  return (
    x.turnInFlight === true ||
    x.hasActiveJobs === true ||
    (x.turnInFlight === undefined &&
      x.hasActiveJobs === undefined &&
      !!x.busy)
  );
}
export function busy(x: Session) {
  return isSessionWorking(x) || !!x.waiting;
}
/**
 * Sessions with work at risk (active turn, pending interview, running job/service,
 * unverified daemon state, or drafts still launching) need archive confirmation.
 * Idle running daemons and local drafts archive immediately.
 */
export function needsArchiveConfirm(x: Session) {
  if (x.isDraft) return !!x.launching;
  return (
    x.turnInFlight === true ||
    x.hasActiveJobs === true ||
    isSessionWorking(x) ||
    !!x.waiting ||
    !!x.requiresArchiveConfirm
  );
}
const UNVERIFIED_RISK_RE = /unverified|inaccessible|shutdown unconfirmed/i;
export function archiveRiskItems(x: Session): {
  items: string[];
  unverified: boolean;
} {
  const raw = (x.risk ?? []).map((s) => s.trim()).filter(Boolean);
  const unverified = raw.some((item) => UNVERIFIED_RISK_RE.test(item));
  const concrete = raw.filter((item) => !UNVERIFIED_RISK_RE.test(item));
  if (concrete.length > 0) {
    return { items: concrete, unverified };
  }
  const inferred: string[] = [];
  if (x.turnInFlight === true || isSessionTurnInFlight(x)) {
    inferred.push("active turn");
  }
  if (x.hasActiveJobs === true) {
    inferred.push("running background job");
  }
  if (x.waiting) {
    inferred.push("pending interview");
  }
  if (inferred.length > 0) {
    return { items: inferred, unverified };
  }
  if (unverified) {
    return { items: [], unverified: true };
  }
  return { items: [], unverified: !!x.requiresArchiveConfirm };
}
export interface ArchiveRiskSnapshot {
  activeRisk: boolean;
  items: string[];
  unverified: boolean;
  dirtyFiles: string[];
}
export function snapshotArchiveRisk(
  x: Session,
  dirtyFiles: readonly string[],
): ArchiveRiskSnapshot {
  const activeRisk = needsArchiveConfirm(x);
  const { items, unverified } = activeRisk
    ? archiveRiskItems(x)
    : { items: [], unverified: false };
  return {
    activeRisk,
    items: [...items],
    unverified,
    dirtyFiles: [...dirtyFiles],
  };
}
export function revokeArchiveActiveWork(
  risk: ArchiveRiskSnapshot,
): ArchiveRiskSnapshot {
  if (!risk.activeRisk && risk.items.length === 0 && !risk.unverified) {
    return risk;
  }
  return {
    ...risk,
    activeRisk: false,
    items: [],
    unverified: false,
  };
}
export function narrowArchiveActiveWork(
  warned: ArchiveRiskSnapshot,
  now: Pick<ArchiveRiskSnapshot, "activeRisk" | "items" | "unverified">,
): ArchiveRiskSnapshot {
  if (!warned.activeRisk && warned.items.length === 0 && !warned.unverified) {
    return warned;
  }
  const items = now.activeRisk
    ? warned.items.filter((item) => now.items.includes(item))
    : [];
  const unverified = now.activeRisk && warned.unverified && now.unverified;
  const hadSpecificWarning = warned.items.length > 0 || warned.unverified;
  const activeRisk =
    warned.activeRisk &&
    now.activeRisk &&
    (!hadSpecificWarning || items.length > 0 || unverified);
  if (
    activeRisk === warned.activeRisk &&
    unverified === warned.unverified &&
    items.length === warned.items.length
  ) {
    return warned;
  }
  return {
    ...warned,
    activeRisk,
    items,
    unverified,
  };
}
export function hasUnwarnedActiveWork(
  warned: ArchiveRiskSnapshot,
  now: ArchiveRiskSnapshot,
): boolean {
  if (!now.activeRisk) return false;
  if (!warned.activeRisk) return true;
  if (now.unverified && !warned.unverified) return true;
  return now.items.some((item) => !warned.items.includes(item));
}
export function hasUnwarnedArchiveRisk(
  warned: ArchiveRiskSnapshot,
  now: ArchiveRiskSnapshot,
): boolean {
  if (hasUnwarnedActiveWork(warned, now)) return true;
  return now.dirtyFiles.some((file) => !warned.dirtyFiles.includes(file));
}
export function formatArchiveRiskPopoverText(risk: {
  items: string[];
  unverified: boolean;
}): string {
  const { items, unverified } = risk;
  if (items.length > 0) {
    const joined = items.join(", ");
    return unverified
      ? `Stops ${joined} (state unverified) — confirm?`
      : `Stops ${joined} — confirm?`;
  }
  if (unverified) {
    return "Daemon state unverified — confirm?";
  }
  return "Stops active work — confirm?";
}
export function archiveRiskPopoverText(x: Session): string {
  return formatArchiveRiskPopoverText(archiveRiskItems(x));
}
function formatActiveRiskToastText(
  title: string,
  risk: { items: string[]; unverified: boolean },
  dirtyClause: string,
): string {
  const { items, unverified } = risk;
  if (items.length > 0) {
    const joined = items.join(", ");
    const unverifiedSuffix = unverified
      ? " (daemon state could not be verified)"
      : "";
    return (
      `Stop and archive “${title}”? This stops ${joined}${unverifiedSuffix}` +
      (dirtyClause ? ` and discards ${dirtyClause}` : "") +
      "."
    );
  }
  if (unverified) {
    return (
      `Stop and archive “${title}”? Daemon state could not be verified; active work may be stopped` +
      (dirtyClause ? ` and ${dirtyClause} discarded` : "") +
      "."
    );
  }
  return (
    `Stop and archive “${title}”? This stops active work` +
    (dirtyClause ? ` and discards ${dirtyClause}` : "") +
    "."
  );
}
export function formatArchiveRiskToastText(
  title: string,
  risk: Pick<
    ArchiveRiskSnapshot,
    "activeRisk" | "items" | "unverified" | "dirtyFiles"
  >,
): string {
  const dirtyLabel =
    risk.dirtyFiles.length === 1
      ? risk.dirtyFiles[0].split("/").at(-1) || risk.dirtyFiles[0]
      : "";
  const dirtyClause =
    risk.dirtyFiles.length === 1
      ? `unsaved edits in ${dirtyLabel}`
      : risk.dirtyFiles.length > 1
        ? `${risk.dirtyFiles.length} unsaved files`
        : "";
  if (!risk.activeRisk) {
    return dirtyClause
      ? `Archive “${title}”? This discards ${dirtyClause}.`
      : `Archive “${title}”?`;
  }
  return formatActiveRiskToastText(title, risk, dirtyClause);
}
export function archiveRiskToastText(x: Session, dirtyClause: string): string {
  return formatActiveRiskToastText(x.title, archiveRiskItems(x), dirtyClause);
}
export function parseTimestampMs(iso?: string | null): number | undefined {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : undefined;
}
export function formatRelativeTime(
  ms: number | null | undefined,
  nowMs: number,
  opts?: { style?: "compact" | "ago" },
): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  const diff = Math.max(0, nowMs - ms);
  if (opts?.style === "ago") {
    if (diff < 45_000) return "just now";
    if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))}m ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    return `${Math.floor(diff / 86_400_000)}d ago`;
  }
  if (diff < 60_000) return "now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  if (diff < 172_800_000) return "Yesterday";
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
  try {
    return new Date(ms).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch {
    return "";
  }
}

export function runtimeDiagnosticsKey(view: {
  session_key: string;
  header: Pick<SessionViewSnapshot["header"], "active_model" | "active_facet">;
  catalog: Pick<SessionViewSnapshot["catalog"], "catalog_revision">;
}): string {
  return JSON.stringify([
    view.session_key,
    view.header.active_model,
    view.header.active_facet,
    view.catalog.catalog_revision,
  ]);
}

export function mcpStatusTone(s: {
  enabled: boolean;
  state: string;
  oauth_required?: boolean;
}): "ok" | "warn" | "err" | "off" {
  if (!s.enabled) return "off";
  const st = (s.state || "").toLowerCase();
  if (st === "connected" || st === "ready" || st === "running") return "ok";
  if (
    st === "error" ||
    st === "failed" ||
    st === "crashed" ||
    st.startsWith("error") ||
    st.startsWith("failed")
  ) {
    return "err";
  }
  if (
    s.oauth_required ||
    st === "connecting" ||
    st === "reconnecting" ||
    st === "starting" ||
    st === "auth_required" ||
    st === "oauth_required" ||
    st === "degraded"
  ) {
    return "warn";
  }
  return "off";
}

export function shouldShowToolFilterInput(
  toolCount: number,
  query: string,
): boolean {
  return toolCount > 8 || query.length > 0;
}

export interface McpHealthSummary {
  total: number;
  errorCount: number;
}

export function summarizeMcpHealth(
  servers?:
    | ReadonlyArray<{
        enabled: boolean;
        state: string;
        oauth_required?: boolean;
      }>
    | null,
): McpHealthSummary {
  if (!servers || servers.length === 0) {
    return { total: 0, errorCount: 0 };
  }
  let errorCount = 0;
  for (const s of servers) {
    if (mcpStatusTone(s) === "err") {
      errorCount += 1;
    }
  }
  return { total: servers.length, errorCount };
}

export function hasMcpServerError(
  servers?:
    | ReadonlyArray<{
        enabled: boolean;
        state: string;
        oauth_required?: boolean;
      }>
    | null,
): boolean {
  return summarizeMcpHealth(servers).errorCount > 0;
}

export interface NonPolytomeHarnessBadge {
  raw: string;
  label: string;
  tooltip: string;
}

export function formatNonPolytomeHarness(
  harnessType?: string | null,
): NonPolytomeHarnessBadge | null {
  const trimmed = harnessType?.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === "polytome") return null;
  const label =
    lower === "cli" || lower === "tui"
      ? "CLI harness"
      : `${trimmed} harness`;
  const tooltip = `Started outside Polytome (${trimmed}). The session may not be aware of full GUI capabilities such as inline <agent-embed> widgets.`;
  return { raw: trimmed, label, tooltip };
}

export function formatExactTime(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "";
  try {
    return new Date(ms).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch {
    return new Date(ms).toISOString();
  }
}
