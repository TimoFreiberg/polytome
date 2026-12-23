import type {
  ClientStoreSnapshot,
  ConfigWatcherStatus,
  HistoricalSessionEntry,
  HostSummary,
  ProjectCandidateEntry,
  SessionReloadStatus,
  ThemeCatalogEntry,
} from "./bridge-contract";
import type {
  FsCatalogResponse,
  SearchConversationsResponse,
} from "./responses";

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
  risk?: string[];
  unread?: boolean;
  error?: string;
  warmUntil?: number;
  latestFyi?: string;
  reloadStatus?: SessionReloadStatus | null;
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
  pinnedProjects?: () => string[];
  setPinnedProjects?: (projects: string[]) => Promise<void>;
  toggleStar?: (id: string) => Promise<boolean>;
  setUnread?: (id: string, unread: boolean) => Promise<void>;
  rename?: (id: string, title: string) => Promise<void>;
  reloadDaemon?: (id: string) => Promise<void>;
  checkLocalPath?: (path: string) => Promise<boolean>;
  revealInFinder?: (path: string) => Promise<void>;
  onNotificationFocus?: (cb: (sessionId: string) => void) => void;
  onMenuAction?: (cb: (action: string) => void) => void;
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
  reconnectNow?: () => void;
  configWatcherStatus?: () => ConfigWatcherStatus | null;
  configure?: (hosts: SshHostInput[]) => Promise<void>;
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
export function busy(x: Session) {
  return !!(x.busy || x.waiting);
}
/**
 * Archiving a running daemon (even an idle one) stops it, so it needs a second press.
 * Local unsaved drafts are not daemons and delete immediately, except while their
 * session is still launching.
 */
export function needsArchiveConfirm(x: Session) {
  if (x.isDraft) return !!x.launching;
  return x.running || busy(x);
}
