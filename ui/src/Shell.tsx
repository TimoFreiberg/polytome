import {
  mergeVisiblePinOrder,
  movePinStep,
  orderProjects,
  orderSessions,
  orderStarredSessions,
  prependStarredPin,
  projectName,
  startPinDrag,
} from "./sidebarOrder";
import {
  createEffect,
  createSignal,
  createMemo,
  For,
  Show,
  onCleanup,
  onMount,
  untrack,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import { TooltipHost } from "./Tooltip";
import {
  defaultLayoutPane,
  dispatchRegisteredPaneFind,
  installPaneFindBridge,
} from "./paneRouter";
import { Modal, hasOpenModal } from "./Modal";
import { formatError } from "./formatError";
import { formatPromptPlainText } from "./polytokenRefs";
import { createPointerHoverGuard } from "./pointerHover";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { Select, type SelectOption } from "./Select";
import { SwitchRow } from "./SwitchRow";
import { SegmentedRadioGroup } from "./SegmentedRadioGroup";
import {
  Archive,
  FolderPlus,
  FolderOpen,
  Folder,
  Search,
  SquarePen,
  PanelLeft,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpCircle,
  Ellipsis,
  WifiOff,
  RotateCw,
  LoaderCircle,
  CircleHelp,
  CircleAlert,
  Settings,
  Plus,
  Pencil,
  X,
  ArchiveRestore,
  Copy,
  Pin,
  SlidersHorizontal,
  ListFilter,
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  FileText,
  FoldVertical,
  Palette,
  Keyboard,
  Server,
  History,
  Info,
  Mail,
  MailOpen,
  UnfoldVertical,
} from "lucide-solid";
import type {
  HistoricalSessionEntry,
  HostSummary,
  NotificationSound,
  NotificationTurnMode,
  ProjectCandidateEntry,
  SessionViewSnapshot,
  SessionWorkbenchState,
  WorkbenchLayout,
} from "./bridge-contract";
import {
  binding,
  pretty,
  chordOf,
  rebind,
  unbind,
  rebindReplace,
  resetKeys,
  listCommands,
  getCommand,
  findBindingConflict,
  registerCommandHandlers,
  executeCommand,
  dispatchCommandKey,
  dispatchMouseNav,
  matchCommand,
  isBuiltInCommand,
  isEditableEditingKey,
  isEditableTarget,
  isImeEvent,
  isRecordingShortcut,
  isReservedChord,
  menuAcceleratorsSnapshot,
  reservedChordTitle,
  setRecordingShortcut,
  type Action,
  type CommandCategory,
  type CommandContext,
} from "./keys";
import {
  type ArchiveRiskSnapshot,
  type Client,
  type DraftDestination,
  type Session,
  type Pane,
  type SshHostInput,
  isSessionTurnInFlight,
  isSessionWorking,
  formatArchiveRiskPopoverText,
  formatArchiveRiskToastText,
  hasUnwarnedActiveWork,
  hasUnwarnedArchiveRisk,
  narrowArchiveActiveWork,
  needsArchiveConfirm,
  snapshotArchiveRisk,
  isScratchProject,
  persist,
  local,
  copyTextWithNotice,
  parseTimestampMs,
  formatRelativeTime,
  formatExactTime,
  summarizeMcpHealth,
} from "./model";
import {
  flushPendingDraftWrites,
  getPromptDraft,
  hasDraftWriteFailures,
  hasPendingDraftWrites,
  hasUnsentDraft,
} from "./drafts";
import {
  clearSessionFileBuffers,
  documentBuffers,
  getAllDirtyBuffers,
  getDirtyFileKeysForSession,
  getDirtyFilesForSession,
  hasSessionDirtyOrSavingBuffers,
} from "./documentBuffers";
import {
  createQuitCoordinator,
  getPersistenceFailureDetails,
  isPersistenceQuitError,
  type PersistenceFailureCategory,
} from "./quitCoordinator";
import { isMacDesktopOverlay } from "./transport";
import { Workbench, type StripActions } from "./Workbench";
import { CommandPalette, type PaletteExtraAction } from "./CommandPalette";
import {
  clearStashedTerminalSelection,
  stashTerminalSelectionForPalette,
} from "./TerminalPane";
import { requestTranscriptJump } from "./Transcript";
import type { ConversationSearchHit } from "./responses";
const DEFAULT_FONT_SIZE_PX = 14;
const MIN_FONT_SIZE_PX = 12;
const MAX_FONT_SIZE_PX = 24;

function clampFontSizePx(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_FONT_SIZE_PX;
  }
  return Math.min(
    MAX_FONT_SIZE_PX,
    Math.max(MIN_FONT_SIZE_PX, Math.round(value)),
  );
}

type ThemeVariantPref = "auto" | "dark" | "light";
type ActivityFilter = "all" | "waiting" | "running" | "unread" | "failed";
type SnoozeEntry =
  | { kind: "until"; untilMs: number; label: string }
  | {
      kind: "until_reply";
      armedAtMs: number;
      hadInFlight: boolean;
      hadWaiting?: boolean;
      hadUnread?: boolean;
      hadError?: string;
      prevLastActiveAtMs?: number;
    };
const SNOOZED_STORAGE_KEY = "snoozed-sessions";

function extractFencedCodeBlocks(markdown: string): string[] {
  const blocks: string[] = [];
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const open = lines[i]!.match(/^[ \t]*(`{3,}|~{3,})([^\n]*)$/);
    if (open) {
      const fence = open[1]!;
      const fenceChar = fence[0]!;
      const fenceLen = fence.length;
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      let j = i + 1;
      while (j < lines.length && !closeRe.test(lines[j]!)) {
        j += 1;
      }
      if (j < lines.length) {
        blocks.push(lines.slice(i + 1, j).join("\n"));
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }
  return blocks;
}

function formatConversationMarkdown(
  session: Session,
  view?: SessionViewSnapshot,
): { markdown: string; hasOlderUnloaded: boolean } {
  const sections: string[] = [];
  let hasOlderUnloaded = false;
  if (view) {
    hasOlderUnloaded = Boolean(view.has_older_history && view.oldest_history_token);
    for (const item of view.transcript) {
      if (item.kind !== "turn") continue;
      const prompt = item.user_prompt?.text?.trim();
      if (prompt) {
        sections.push(`## User\n\n${prompt}`);
      }
      const answer = item.final_answer_markdown?.trim();
      if (answer) {
        sections.push(`## Assistant\n\n${answer}`);
      }
    }
  } else {
    const prompt = session.prompt?.trim();
    if (prompt) sections.push(`## User\n\n${prompt}`);
    const answer = session.answer?.trim();
    if (answer) sections.push(`## Assistant\n\n${answer}`);
  }
  if (sections.length === 0) {
    return { markdown: "", hasOlderUnloaded };
  }
  const title = (view?.header.title || session.title || "Conversation").trim();
  const prefix = hasOlderUnloaded
    ? `# ${title}\n\n<!-- Older history not loaded -->\n\n`
    : `# ${title}\n\n`;
  return {
    markdown: prefix + sections.join("\n\n"),
    hasOlderUnloaded,
  };
}

function extractLastCodeBlock(
  session: Session,
  view?: SessionViewSnapshot,
  chatRoot?: ParentNode | null,
): string | null {
  if (view) {
    for (let i = view.transcript.length - 1; i >= 0; i -= 1) {
      const item = view.transcript[i];
      if (!item || item.kind !== "turn") continue;
      if (item.final_answer_markdown) {
        const blocks = extractFencedCodeBlocks(item.final_answer_markdown);
        if (blocks.length > 0) return blocks[blocks.length - 1]!;
      }
      for (let j = item.pre_answer_prose.length - 1; j >= 0; j -= 1) {
        const blocks = extractFencedCodeBlocks(item.pre_answer_prose[j]!);
        if (blocks.length > 0) return blocks[blocks.length - 1]!;
      }
    }
  } else {
    for (const text of [session.answer, session.prompt]) {
      if (!text) continue;
      const blocks = extractFencedCodeBlocks(text);
      if (blocks.length > 0) return blocks[blocks.length - 1]!;
    }
  }
  if (chatRoot) {
    const codeNodes = chatRoot.querySelectorAll<HTMLElement>(
      '[data-pane="chat"] pre code',
    );
    for (let i = codeNodes.length - 1; i >= 0; i -= 1) {
      const txt = codeNodes[i]?.textContent ?? "";
      if (txt.trim().length > 0) return txt.replace(/\n$/, "");
    }
  }
  return null;
}

function formatSnoozeBadge(entry: SnoozeEntry, nowMs: number): string {
  if (entry.kind === "until_reply") return "Until reply";
  const rem = Math.max(0, entry.untilMs - nowMs);
  if (rem < 3_600_000) {
    return `${Math.max(1, Math.ceil(rem / 60_000))}m`;
  }
  if (rem < 24 * 3_600_000 && entry.label === "1h") {
    return `${Math.max(1, Math.round(rem / 3_600_000))}h`;
  }
  return entry.label || "Snoozed";
}
const ACTIVITY_FILTERS: ReadonlyArray<{ id: ActivityFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "waiting", label: "Waiting" },
  { id: "running", label: "Running" },
  { id: "unread", label: "Unread" },
  { id: "failed", label: "Failed" },
];
function matchesActivityFilter(x: Session, filter: ActivityFilter): boolean {
  if (filter === "all") return true;
  if (filter === "waiting") return !!x.waiting;
  if (filter === "running") return isSessionWorking(x);
  if (filter === "unread") return !!x.unread;
  return !!x.error;
}
function matchesActivityView(x: Session): boolean {
  return (
    !!x.unread ||
    !!x.waiting ||
    !!x.error ||
    matchesActivityFilter(x, "running")
  );
}
type ThemeOption = {
  id: string;
  title: string;
  source?: string;
  tokens: Record<string, string>;
  dark_tokens?: Record<string, string>;
  light_tokens?: Record<string, string>;
};
const fallbackThemes: ThemeOption[] = [
  { id: "default", title: "Polytoken Default", source: "polytoken_builtin", tokens: {} },
];

type SettingsTabId =
  | "Appearance"
  | "Notifications"
  | "Shortcuts"
  | "SSH Hosts"
  | "Updates";
function settingsTabDomId(tabId: string): string {
  return `settings-tab-${tabId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
}
const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTabId;
  label: string;
  icon: () => JSX.Element;
}> = [
  { id: "Appearance", label: "Appearance", icon: () => <Palette /> },
  { id: "Notifications", label: "Notifications", icon: () => <Bell /> },
  { id: "Shortcuts", label: "Shortcuts", icon: () => <Keyboard /> },
  { id: "SSH Hosts", label: "SSH Hosts", icon: () => <Server /> },
  { id: "Updates", label: "Updates", icon: () => <ArrowUpCircle /> },
];
const COMMAND_CATEGORIES: readonly CommandCategory[] = [
  "Navigation",
  "Session",
  "Workspace",
  "Controls",
  "Annotations",
  "General",
];

function themeSwatches(
  t: ThemeOption,
  variant: "dark" | "light",
): readonly [string, string, string, string] {
  const tokens =
    (variant === "light" ? t.light_tokens : t.dark_tokens) ?? t.tokens ?? {};
  const isLight = variant === "light";
  const bg = tokens["bg"] || (isLight ? "#f7f7f8" : "#181818");
  const surface =
    tokens["rail"] || tokens["surface"] || (isLight ? "#eceef1" : "#212121");
  const fg = tokens["fg"] || (isLight ? "#1c1e21" : "#dcdcdc");
  const accent =
    tokens["accent"] || tokens["gold"] || (isLight ? "#0064dc" : "#78c8ff");
  return [bg, surface, fg, accent];
}

function highlightMatch(text: string, rawQuery: string): JSX.Element {
  const q = rawQuery.trim();
  if (!q) return text;
  const lower = text.toLowerCase();
  const qLower = q.toLowerCase();
  const directIdx = lower.indexOf(qLower);
  if (directIdx >= 0) {
    const before = text.slice(0, directIdx);
    const hit = text.slice(directIdx, directIdx + q.length);
    const after = text.slice(directIdx + q.length);
    return (
      <>
        {before}
        <mark class="picker-match">{hit}</mark>
        {after}
      </>
    );
  }
  const indices = new Set<number>();
  let pos = 0;
  for (const ch of qLower) {
    const idx = lower.indexOf(ch, pos);
    if (idx < 0) return text;
    indices.add(idx);
    pos = idx + 1;
  }
  const parts: Array<{ text: string; hit: boolean }> = [];
  for (let i = 0; i < text.length; i += 1) {
    const isHit = indices.has(i);
    const prev = parts[parts.length - 1];
    if (prev && prev.hit === isHit) prev.text += text[i]!;
    else parts.push({ text: text[i]!, hit: isHit });
  }
  return (
    <For each={parts}>
      {(part) =>
        part.hit ? <mark class="picker-match">{part.text}</mark> : part.text
      }
    </For>
  );
}

function hostTint(id: string) {
  let hash = 0;
  for (const ch of id) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) | 0;
  return `hsl(${(Math.imul(hash, 137) >>> 0) % 360} 58% 50%)`;
}

const LEFT_SIDEBAR_MIN = 120;
const LEFT_SIDEBAR_MAX = 420;
const WORKBENCH_MIN_WIDTH = 280;
const RIGHT_SIDEBAR_MIN_WIDTH = 240;
const LEFT_SIDEBAR_STORAGE_KEY = "left-sidebar-width";
const LEFT_SIDEBAR_OPEN_STORAGE_KEY = "left-sidebar-open";
const HOVER_PREVIEW_DELAY_MS = 450;
const HOVER_PREVIEW_CLOSE_DELAY_MS = 160;
const HOVER_PREVIEW_WIDTH = 304;

function clampLeftSidebarPreference(width: number): number {
  return Math.round(
    Math.max(LEFT_SIDEBAR_MIN, Math.min(LEFT_SIDEBAR_MAX, width)),
  );
}

function measureHorizontalLayoutWidth(el: Element | null | undefined): number {
  if (!el || typeof window === "undefined") return 0;
  const style = window.getComputedStyle(el);
  if (style.display === "none") return 0;
  const rect = el.getBoundingClientRect();
  const ml = Number.parseFloat(style.marginLeft) || 0;
  const mr = Number.parseFloat(style.marginRight) || 0;
  return Math.max(0, Math.round(rect.width + ml + mr));
}

function clampLeftSidebarWidth(
  width: number,
  opts: {
    viewportWidth?: number;
    splitOpen?: boolean;
    dividerWidth?: number;
  } = {},
): number {
  const viewportWidth =
    opts.viewportWidth ??
    (typeof window !== "undefined" && window.innerWidth > 0
      ? window.innerWidth
      : 0);
  const reserved =
    WORKBENCH_MIN_WIDTH +
    (opts.splitOpen ? RIGHT_SIDEBAR_MIN_WIDTH : 0) +
    Math.max(0, opts.dividerWidth ?? 0);
  const vwMax =
    viewportWidth > 0
      ? Math.min(
          Math.floor(viewportWidth * 0.45),
          viewportWidth - reserved,
        )
      : LEFT_SIDEBAR_MAX;
  const maxWidth = Math.max(
    LEFT_SIDEBAR_MIN,
    Math.min(LEFT_SIDEBAR_MAX, vwMax),
  );
  return Math.round(Math.max(LEFT_SIDEBAR_MIN, Math.min(maxWidth, width)));
}

function sessionStatusBadge(
  x: Session,
): { label: string; tone: string } | null {
  if (x.disconnected) return { label: "Disconnected", tone: "error" };
  if (x.error) return { label: "Error", tone: "error" };
  if (x.waiting) return { label: "Waiting", tone: "waiting" };
  if (isSessionTurnInFlight(x)) return { label: "Working", tone: "busy" };
  if (x.hasActiveJobs) return { label: "Background job", tone: "jobs" };
  if (x.unread) return { label: "Unread", tone: "unread" };
  return null;
}

export function Shell(p: {
  client: Client;
  render: (
    session: Session,
    pane: Pane,
    api: () => StripActions,
    opts?: { active?: () => boolean; autoResumeSeq?: () => number },
  ) => JSX.Element;
}) {
  const c = p.client,
    asyncArchiveFailures = new Map<string, string>(),
    [id, choose] = createSignal(local("last", "")),
    [autoResumeIntent, setAutoResumeIntent] = createSignal<{
      id: string;
      seq: number;
    } | null>(null);
  let autoResumeSeq = 0;
  const [fold, setFold] = createSignal(local<string[]>("fold", [])),
    [side, setSide] = createSignal(
      local<boolean>(LEFT_SIDEBAR_OPEN_STORAGE_KEY, true) !== false,
    ),
    [fontSizePx, setFontSizePx] = createSignal(
      clampFontSizePx(local<number>("font-size-px", DEFAULT_FONT_SIZE_PX)),
    ),
    [localThemeOverride, setLocalThemeOverride] = createSignal<string | null>(
      null,
    ),
    [localVariantOverride, setLocalVariantOverride] =
      createSignal<ThemeVariantPref | null>(null),
    [systemLight, setSystemLight] = createSignal(
      typeof window !== "undefined" &&
        !!window.matchMedia?.("(prefers-color-scheme: light)").matches,
    );
  function toggle(next: boolean) {
    setSide(next);
    persist(LEFT_SIDEBAR_OPEN_STORAGE_KEY, next);
  }
  function shortcutTitle(label: string, action: Action): string {
    const chord = binding(action);
    return chord ? `${label} (${pretty(chord)})` : label;
  }
  function applyFontSizePx(next: number, shouldSave = true) {
    const clamped = clampFontSizePx(next);
    setFontSizePx(clamped);
    document.documentElement.style.setProperty("--pt-font-size", `${clamped}px`);
    document.documentElement.style.setProperty(
      "--pt-font-scale",
      String(clamped / DEFAULT_FONT_SIZE_PX),
    );
    if (shouldSave) {
      persist("font-size-px", clamped);
      updatePref({ font_size_px: clamped }, "font size");
    }
  }
  onMount(() => {
    const relativeTimeTimer = window.setInterval(
      () => setRelativeTimeNow(Date.now()),
      60_000,
    );
    onCleanup(() => window.clearInterval(relativeTimeTimer));
    applyFontSizePx(fontSizePx(), false);
    const mq = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!mq) return;
    const onChange = (ev: MediaQueryListEvent) => setSystemLight(ev.matches);
    mq.addEventListener?.("change", onChange);
    onCleanup(() => mq.removeEventListener?.("change", onChange));
  });
  const notifTurnMode = createMemo<NotificationTurnMode>(
    () => c.preferences?.().notifications_turn_mode ?? "unfocused",
  );
  const notifPermissionsEnabled = createMemo<boolean>(
    () => c.preferences?.().notifications_permissions_enabled ?? true,
  );
  const notifQuestionsEnabled = createMemo<boolean>(
    () => c.preferences?.().notifications_questions_enabled ?? true,
  );
  const notifSound = createMemo<NotificationSound>(
    () => c.preferences?.().notifications_sound ?? "default",
  );
  const bundlePolytomeSkills = createMemo<boolean>(
    () => c.preferences?.().bundle_polytome_skills ?? true,
  );
  const preventSleepWhileRunning = createMemo<boolean>(
    () => c.preferences?.().prevent_sleep_while_running ?? false,
  );
  const NOTIFICATION_SOUNDS: ReadonlyArray<{
    value: NotificationSound;
    label: string;
  }> = [
    { value: "default", label: "Default" },
    { value: "none", label: "None" },
    { value: "Glass", label: "Glass" },
    { value: "Ping", label: "Ping" },
    { value: "Pop", label: "Pop" },
    { value: "Purr", label: "Purr" },
    { value: "Tink", label: "Tink" },
    { value: "Basso", label: "Basso" },
  ];
  function updatePref(
    patch: Partial<NonNullable<ReturnType<NonNullable<Client["preferences"]>>>>,
    failureLabel = "preferences",
  ) {
    void c.savePrefs?.(patch).catch((err) => {
      const detail = formatError(err, "");
      note(
        detail
          ? `Could not save ${failureLabel}. ${detail}`
          : `Could not save ${failureLabel}.`,
        7000,
      );
    });
  }

  const savedThemePref = createMemo<string | null>(() => {
    const id = c.preferences?.().theme_id?.trim();
    return id ? id : null;
  });
  const savedVariantPref = createMemo<ThemeVariantPref | null>(() => {
    const v = c.preferences?.().theme_variant?.trim().toLowerCase();
    return v === "auto" || v === "dark" || v === "light" ? v : null;
  });
  const themePrefOverride = createMemo<string | null>(() =>
    c.savePrefs ? savedThemePref() : localThemeOverride(),
  );
  const variantPrefOverride = createMemo<ThemeVariantPref | null>(() =>
    c.savePrefs ? savedVariantPref() : localVariantOverride(),
  );
  function applyThemePref(next: string | null) {
    if (c.savePrefs) {
      updatePref({ theme_id: next ?? "" }, "theme preference");
    } else {
      setLocalThemeOverride(next);
    }
  }
  function applyVariantPref(next: ThemeVariantPref | null) {
    if (c.savePrefs) {
      updatePref({ theme_variant: next ?? "" }, "theme variant");
    } else {
      setLocalVariantOverride(next);
    }
  }
  function resetThemePrefs() {
    if (c.savePrefs) {
      updatePref({ theme_id: "", theme_variant: "" }, "theme preferences");
    } else {
      setLocalThemeOverride(null);
      setLocalVariantOverride(null);
    }
  }

  const theme = createMemo(
    () =>
      themePrefOverride() ??
      c.configuredTheme?.().id ??
      "default",
  );
  const configuredThemeVariant = createMemo<ThemeVariantPref>(
    () => c.configuredTheme?.().variant ?? "auto",
  );
  const themeVariantPref = createMemo<ThemeVariantPref>(
    () => variantPrefOverride() ?? configuredThemeVariant(),
  );
  const resolvedVariant = createMemo<"dark" | "light">(() => {
    const pref = themeVariantPref();
    if (pref === "dark" || pref === "light") return pref;
    return systemLight() ? "light" : "dark";
  });
  createEffect(() => {
    persist("theme-variant", themeVariantPref());
  });
  createEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.dataset.variant = resolvedVariant();
    }
  });
  const [modal, setModal] = createSignal(""),
    [paletteInitialQuery, setPaletteInitialQuery] = createSignal(""),
    [query, search] = createSignal(""),
    [record, setRecord] = createSignal<Action>(),
    [recordError, setRecordError] = createSignal(""),
    [recordConflict, setRecordConflict] = createSignal<{
      action: Action;
      chord: string;
      conflictId?: string;
      conflictTitle: string;
      reserved: boolean;
      replaceable: boolean;
    } | null>(null),
    [shortcutQuery, setShortcutQuery] = createSignal(""),
    [armedRemoveHost, setArmedRemoveHost] = createSignal<string | null>(null),
    [projectsLoading, setProjectsLoading] = createSignal(false),
    [rootsSaved, setRootsSaved] = createSignal(false),
    [historyLoading, setHistoryLoading] = createSignal(false),
    [pending, stop] = createSignal(""),
    [alert, notify] = createSignal(""),
    [undo, allow] = createSignal(""),
    [confirm, arm] = createSignal<{
      id: string;
      title: string;
      risk: ArchiveRiskSnapshot;
    }>(),
    [confirmAnchor, setConfirmAnchor] = createSignal<HTMLElement | null>(null),
    [confirmPopoverEl, setConfirmPopoverEl] = createSignal<
      HTMLElement | undefined
    >(undefined),
    [confirmPopoverPos, setConfirmPopoverPos] = createSignal<{
      left: number;
      top: number;
    }>({ left: 0, top: 0 }),
    [confirmBatch, armBatch] = createSignal<{
      ids: string[];
      confirmIds: Set<string>;
    }>(),
    [selected, setSelected] = createSignal<string[]>([]),
    [anchor, setAnchor] = createSignal(""),
    [ctxMenu, setCtxMenu] = createSignal<{
      x?: number;
      y?: number;
      anchor?: HTMLElement | null;
      ids: string[];
      invoker?: HTMLElement | null;
      temporarySelection?: boolean;
    } | null>(null),
    [projMenu, setProjMenu] = createSignal<{
      x: number;
      y: number;
      path: string;
      groupKey: string;
      canReveal: boolean;
      invoker?: HTMLElement | null;
    } | null>(null),
    [activityFilter, setActivityFilter] = createSignal<ActivityFilter>("all"),
    [activityViewActive, setActivityViewActive] = createSignal(false),
    [snoozedMap, setSnoozedMap] = createSignal<Record<string, SnoozeEntry>>(
      local<Record<string, SnoozeEntry>>(SNOOZED_STORAGE_KEY, {}),
    ),
    [pendingArchiveIds, setPendingArchiveIds] = createSignal<ReadonlySet<string>>(
      new Set(),
    ),
    [snoozedCollapsed, setSnoozedCollapsed] = createSignal(false),
    [reconnectingBanner, setReconnectingBanner] = createSignal(false),
    [dismissedRecoveryWarnings, setDismissedRecoveryWarnings] = createSignal<
      ReadonlySet<string>
    >(new Set()),
    [filterMenuOpen, setFilterMenuOpen] = createSignal(false),
    [renamingId, setRenamingId] = createSignal(""),
    [renameDraft, setRenameDraft] = createSignal(""),
    [relativeTimeNow, setRelativeTimeNow] = createSignal(Date.now()),
    [historyRows, setHistoryRows] = createSignal<HistoricalSessionEntry[]>([]),
    [historyNote, setHistoryNote] = createSignal(""),
    [hostAlias, setHostAlias] = createSignal(""),
    [hostNote, setHostNote] = createSignal(""),
    [modalKbdIdx, setModalKbdIdx] = createSignal(0),
    modalHover = createPointerHoverGuard(),
    resetModalKbdIdx = (idx = 0) => {
      modalHover.reset();
      setModalKbdIdx(idx);
    },
    [projectRows, setProjectRows] = createSignal<ProjectCandidateEntry[]>([]),
    [projectRoots, setProjectRoots] = createSignal<string[]>(["~/src"]),
    [rootsOpen, setRootsOpen] = createSignal(false),
    [rootsDraft, setRootsDraft] = createSignal("~/src"),
    [pickerHost, setPickerHost] = createSignal("local"),
    [editingHost, setEditingHost] = createSignal(""),
    [returnToPicker, setReturnToPicker] = createSignal(false),
    [savingHosts, setSavingHosts] = createSignal(false),
    [recentFilesByKey, setRecentFilesByKey] = createSignal<
      Record<string, string[]>
    >({});
  function setRecordingAction(next?: Action) {
    setRecord(next);
    setRecordingShortcut(next !== undefined);
  }
  onCleanup(() => setRecordingShortcut(false));
  let historySeq = 0,
    projectSeq = 0,
    rootsSavedTimer: number | undefined,
    pickerListEl: HTMLDivElement | undefined;
  onCleanup(() => clearTimeout(rootsSavedTimer));
  function hostIdOfSession(x: Session): string {
    if (x.hostId) return x.hostId;
    return !x.host || x.host === "local"
      ? "local"
      : x.host.startsWith("ssh:")
        ? x.host
        : "ssh:" + x.host;
  }
  function hostLabelOf(hostId: string, fallback?: string): string {
    if (fallback && fallback !== hostId) return fallback.replace(/^ssh:/, "");
    return hostId === "local" ? "local" : hostId.replace(/^ssh:/, "");
  }
  function groupKeyOf(x: Session): string {
    const h = hostIdOfSession(x);
    const pth = (x.projectPath || x.project || "").replace(/\/+$/, "") || x.project;
    return h + "\0" + pth;
  }
  function recentFilesKeyOf(x?: Session): string {
    if (!x) return "";
    const h = hostIdOfSession(x);
    const root = (x.projectPath || "").replace(/\/+$/, "");
    return h + "\0" + (root || x.id);
  }
  function recordRecentFile(x: Session | undefined, relPath: string) {
    const clean = relPath.replace(/^\/+/, "");
    const key = recentFilesKeyOf(x);
    if (!clean || !key) return;
    const prev =
      recentFilesByKey()[key] ?? local<string[]>("recent-files:" + key, []);
    const next = [clean, ...prev.filter((p) => p !== clean)].slice(0, 30);
    setRecentFilesByKey((map) => ({ ...map, [key]: next }));
    persist("recent-files:" + key, next);
  }
  function recentFilesForSession(x?: Session): string[] {
    if (!x) return [];
    const key = recentFilesKeyOf(x);
    const mru =
      recentFilesByKey()[key] ?? local<string[]>("recent-files:" + key, []);
    const wb = local<SessionWorkbenchState | null>("workbench:" + x.id, null);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const pth of mru) {
      const clean = pth.replace(/^\/+/, "");
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
    if (wb?.active_tab_id?.startsWith("fs:")) {
      const activeRel = wb.active_tab_id.slice(3).replace(/^\/+/, "");
      if (activeRel && !seen.has(activeRel)) {
        seen.add(activeRel);
        out.push(activeRel);
      }
    }
    for (const tab of wb?.tabs ?? []) {
      if (!tab.id.startsWith("fs:")) continue;
      const rel = tab.id.slice(3).replace(/^\/+/, "");
      if (rel && !seen.has(rel)) {
        seen.add(rel);
        out.push(rel);
      }
    }
    return out;
  }
  function projectPinIdOf(g: string): string {
    const idx = g.indexOf("\0");
    return idx >= 0 ? g.slice(0, idx) + ":" + g.slice(idx + 1) : g;
  }
  const pinnedProjectList = createMemo(() => c.pinnedProjects?.() ?? []),
    pinnedProjectSet = createMemo(() => new Set(pinnedProjectList())),
    isProjectPinned = (g: string) => pinnedProjectSet().has(projectPinIdOf(g));
  function savePinnedProjects(ids: string[]) {
    if (!c.setPinnedProjects) return;
    void c.setPinnedProjects(ids).catch((err) => {
      note("Could not update pinned projects. " + formatError(err));
    });
  }
  function togglePinProject(g: string) {
    if (!c.setPinnedProjects) return;
    const pid = projectPinIdOf(g);
    const cur = pinnedProjectList();
    const next = cur.includes(pid)
      ? cur.filter((p) => p !== pid)
      : [...cur, pid];
    savePinnedProjects(next);
  }
  const sessionPins = () => c.pinnedSessionOrder?.() ?? [];
  function saveSessionPins(ids: string[]) {
    void c.setPinnedSessionOrder?.(ids).catch((err) => {
      note("Could not save pinned session order. " + formatError(err));
    });
  }
  function saveGroupPins(ids: string[]) {
    const group = new Set(ids);
    saveSessionPins([...ids, ...sessionPins().filter((id) => !group.has(id))]);
  }
  function groupAllSessions(g: string): Session[] {
    return c.sessions().filter((x) => groupKeyOf(x) === g);
  }
  function visibleGroupStarredIds(g: string): string[] {
    return orderedGroupSessions(g)
      .filter((s) => s.starred)
      .map((s) => s.id);
  }
  function saveVisibleGroupPins(g: string, nextVisible: string[]) {
    const allStarred = orderStarredSessions(groupAllSessions(g), sessionPins());
    saveGroupPins(mergeVisiblePinOrder(allStarred, nextVisible));
  }
  function visiblePinnedProjects(): string[] {
    return filteredGroups()
      .filter((g) => isProjectPinned(g))
      .map(projectPinIdOf);
  }
  function saveVisibleProjectPins(nextVisible: string[]) {
    savePinnedProjects(mergeVisiblePinOrder(pinnedProjectList(), nextVisible));
  }
  function focusMovedSidebarTarget(
    invoker: HTMLElement | null | undefined,
    fallback: () => HTMLElement | null,
  ) {
    const resolve = () =>
      invoker &&
      invoker.isConnected &&
      invoker.matches("button, [tabindex]:not([tabindex='-1'])")
        ? invoker
        : fallback();
    const target = resolve();
    if (target) target.focus({ preventScroll: true });
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (
        !active ||
        active === document.body ||
        active === document.documentElement
      ) {
        resolve()?.focus({ preventScroll: true });
      }
    });
  }
  function movePinnedProject(
    g: string,
    delta: -1 | 1,
    invoker?: HTMLElement | null,
  ) {
    const pinId = projectPinIdOf(g);
    const nextVisible = movePinStep(visiblePinnedProjects(), pinId, delta);
    if (!nextVisible) return;
    saveVisibleProjectPins(nextVisible);
    focusMovedSidebarTarget(
      invoker,
      () =>
        shellEl?.querySelector<HTMLElement>(
          `[data-project-group="${CSS.escape(pinId)}"] button[aria-haspopup="menu"], [data-project-group="${CSS.escape(pinId)}"] button.project`,
        ) ?? null,
    );
  }
  function movePinnedSession(
    x: Session,
    delta: -1 | 1,
    invoker?: HTMLElement | null,
  ) {
    if (x.isDraft || !x.starred || isSessionSnoozed(x)) return;
    const g = groupKeyOf(x);
    const nextVisible = movePinStep(visibleGroupStarredIds(g), x.id, delta);
    if (!nextVisible) return;
    saveVisibleGroupPins(g, nextVisible);
    focusMovedSidebarTarget(
      invoker,
      () =>
        shellEl?.querySelector<HTMLElement>(
          `.sidebar [data-session-id="${CSS.escape(x.id)}"] > button.fill`,
        ) ?? null,
    );
  }
  function togglePinSession(x: Session) {
    if (!c.toggleStar || x.isDraft) return;
    void c.toggleStar(x.id).then((starred) => {
      if (starred) {
        saveGroupPins(
          prependStarredPin(groupAllSessions(groupKeyOf(x)), sessionPins(), x.id),
        );
      } else {
        saveSessionPins(sessionPins().filter((id) => id !== x.id));
      }
    }).catch((err) => {
      note("Could not pin session. " + formatError(err));
    });
  }
  function isSessionSnoozed(x: Session, now = relativeTimeNow()): boolean {
    const entry = snoozedMap()[x.id];
    if (!entry) return false;
    if (entry.kind === "until") {
      return now < entry.untilMs;
    }
    return true;
  }
  function snoozeSession(
    x: Session,
    preset: "1h" | "tomorrow" | "until_reply",
  ) {
    if (x.isDraft) return;
    const now = Date.now();
    let entry: SnoozeEntry;
    let labelText: string;
    if (preset === "1h") {
      entry = { kind: "until", untilMs: now + 3_600_000, label: "1h" };
      labelText = "for 1 hour";
    } else if (preset === "tomorrow") {
      const nextDay = new Date(now);
      nextDay.setDate(nextDay.getDate() + 1);
      nextDay.setHours(9, 0, 0, 0);
      entry = { kind: "until", untilMs: nextDay.getTime(), label: "Tomorrow" };
      labelText = "until tomorrow";
    } else {
      entry = {
        kind: "until_reply",
        armedAtMs: now,
        hadInFlight: !!(x.turnInFlight ?? x.busy),
        hadWaiting: !!x.waiting,
        hadUnread: !!x.unread,
        hadError: x.error || (x.unreadError ? "__unread_error__" : undefined),
        prevLastActiveAtMs: x.lastActiveAtMs,
      };
      labelText = "until reply";
    }
    const next = { ...snoozedMap(), [x.id]: entry };
    setRelativeTimeNow(now);
    setSnoozedMap(next);
    persist(SNOOZED_STORAGE_KEY, next);
    setSnoozedCollapsed(false);
    note(`Snoozed “${x.title}” ${labelText}`);
  }
  function markArchivePending(ids: Iterable<string>) {
    setPendingArchiveIds((prev) => {
      const next = new Set(prev);
      let changed = false;
      for (const sid of ids) {
        if (!next.has(sid)) {
          next.add(sid);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }
  function clearArchivePending(ids: Iterable<string>) {
    setPendingArchiveIds((prev) => {
      let changed = false;
      const next = new Set(prev);
      for (const sid of ids) {
        if (next.delete(sid)) changed = true;
      }
      return changed ? next : prev;
    });
  }
  function unsnoozeSession(sessionId: string) {
    const cur = snoozedMap();
    if (!(sessionId in cur)) return;
    const next = { ...cur };
    delete next[sessionId];
    setSnoozedMap(next);
    persist(SNOOZED_STORAGE_KEY, next);
  }
  createEffect(() => {
    const sessions = c.sessions();
    const pendingSet = pendingArchiveIds();
    const now = relativeTimeNow();
    const cur = snoozedMap();
    const keys = Object.keys(cur);
    if (keys.length === 0) return;
    const byId = new Map(sessions.map((s) => [s.id, s]));
    let changed = false;
    const next: Record<string, SnoozeEntry> = { ...cur };
    for (const sid of keys) {
      const entry = cur[sid]!;
      const sess = byId.get(sid);
      if (!sess) {
        if (pendingSet.has(sid)) continue;
        delete next[sid];
        changed = true;
        continue;
      }
      if (entry.kind === "until") {
        if (now >= entry.untilMs) {
          delete next[sid];
          changed = true;
        }
      } else {
        const inFlight = !!(sess.turnInFlight ?? sess.busy);
        const waiting = !!sess.waiting;
        const unread = !!sess.unread;
        const errorVal =
          sess.error || (sess.unreadError ? "__unread_error__" : "");
        const hadWaiting = !!entry.hadWaiting;
        const hadUnread = !!entry.hadUnread;
        const hadError = entry.hadError ?? "";
        const newWaiting = waiting && !hadWaiting;
        const newUnread = unread && !hadUnread;
        const newError = !!errorVal && errorVal !== hadError;
        const completedTurn = entry.hadInFlight && !inFlight;
        const newIdleActivity =
          !inFlight &&
          typeof sess.lastActiveAtMs === "number" &&
          (typeof entry.prevLastActiveAtMs === "number"
            ? sess.lastActiveAtMs > entry.prevLastActiveAtMs
            : sess.lastActiveAtMs > entry.armedAtMs);
        const replyArrived =
          newWaiting ||
          newUnread ||
          newError ||
          completedTurn ||
          newIdleActivity;
        if (replyArrived) {
          delete next[sid];
          changed = true;
        } else {
          const nextHadInFlight = entry.hadInFlight || inFlight;
          const nextHadWaiting = hadWaiting && waiting;
          const nextHadUnread = hadUnread && unread;
          const nextHadError =
            hadError && errorVal === hadError ? hadError : undefined;
          const nextPrevLastActiveAtMs =
            inFlight && typeof sess.lastActiveAtMs === "number"
              ? sess.lastActiveAtMs
              : entry.prevLastActiveAtMs;
          if (
            nextHadInFlight !== entry.hadInFlight ||
            nextHadWaiting !== hadWaiting ||
            nextHadUnread !== hadUnread ||
            (nextHadError ?? "") !== hadError ||
            nextPrevLastActiveAtMs !== entry.prevLastActiveAtMs
          ) {
            next[sid] = {
              ...entry,
              hadInFlight: nextHadInFlight,
              hadWaiting: nextHadWaiting,
              hadUnread: nextHadUnread,
              hadError: nextHadError,
              prevLastActiveAtMs: nextPrevLastActiveAtMs,
            };
            changed = true;
          }
        }
      }
    }
    if (changed) {
      setSnoozedMap(next);
      persist(SNOOZED_STORAGE_KEY, next);
    }
  });
  function orderedGroupSessions(
    g: string,
    filter: ActivityFilter = activityFilter(),
    activityOnly: boolean = activityViewActive(),
  ): Session[] {
    const ordered = orderSessions(groupAllSessions(g), sessionPins()).filter(
      (x) => !isSessionSnoozed(x),
    );
    if (activityOnly) {
      return ordered.filter((x) => matchesActivityView(x));
    }
    return filter === "all"
      ? ordered
      : ordered.filter((x) => matchesActivityFilter(x, filter));
  }
  const isFilterActive = createMemo(
    () => activityViewActive() || activityFilter() !== "all",
  );
  const snoozedSessions = createMemo(() => {
    const list = c.sessions().filter((x) => isSessionSnoozed(x));
    if (activityViewActive()) return list.filter((x) => matchesActivityView(x));
    const f = activityFilter();
    return f === "all" ? list : list.filter((x) => matchesActivityFilter(x, f));
  });
  const current = createMemo(
      () => c.sessions().find((x) => x.id === id()) ?? c.sessions()[0],
    ),
    groups = createMemo(() => {
      const names = new Map<string, string>();
      for (const x of c.sessions()) {
        if (!isSessionSnoozed(x)) names.set(groupKeyOf(x), x.project);
      }
      return orderProjects(names, pinnedProjectList());
    }),
    filteredGroups = createMemo(() => {
      const f = activityFilter();
      const activityOnly = activityViewActive();
      const gs = groups();
      if (!activityOnly && f === "all") return gs;
      return gs.filter((g) => orderedGroupSessions(g, f, activityOnly).length > 0);
    }),
    visibleSessions = createMemo(() => [
      ...filteredGroups()
        .filter((g) => isFilterActive() || !fold().includes(g))
        .flatMap((g) =>
          orderedGroupSessions(g, activityFilter(), activityViewActive()),
        ),
      ...(!snoozedCollapsed() ? snoozedSessions() : []),
    ]),
    themes = createMemo<ThemeOption[]>(() => {
      const list = c.themes?.() ?? [];
      return list.length
        ? list.map((t) => ({
            id: t.id,
            title: t.title || t.id,
            source: t.source,
            tokens: t.tokens ?? {},
            dark_tokens: t.dark_tokens,
            light_tokens: t.light_tokens,
          }))
        : fallbackThemes;
    }),
    themeStyle = createMemo(() => {
      const entry =
        themes().find((t) => t.id === theme()) ??
        themes().find((t) => t.id === "default") ??
        themes()[0];
      const variant = resolvedVariant();
      const tokens =
        (variant === "light" ? entry?.light_tokens : entry?.dark_tokens) ??
        entry?.tokens ??
        {};
      const style: Record<string, string> = {};
      for (const [key, value] of Object.entries(tokens)) {
        if (value && /^[a-z0-9-]+$/i.test(key)) {
          style["--" + key] = value;
        }
      }
      if (style["--accent"] && !style["--gold"]) {
        style["--gold"] = style["--accent"];
      }
      return style;
    }),
    sshHosts = createMemo(() => {
      const configs = new Map(
        (c.preferences?.().ssh_hosts ?? []).map(config => [config.alias, config]),
      );
      for (const host of c.hosts?.() ?? []) {
        if (host.is_local) continue;
        const alias = host.ssh_target || host.host_id.replace(/^ssh:/, "");
        if (!configs.has(alias)) configs.set(alias, { alias });
      }
      return [...configs.values()];
    });
  const storedLeftWidth = local<number | null>(LEFT_SIDEBAR_STORAGE_KEY, null);
  const [leftSidebarWidth, setLeftSidebarWidth] = createSignal<number | null>(
    typeof storedLeftWidth === "number" && Number.isFinite(storedLeftWidth)
      ? clampLeftSidebarPreference(storedLeftWidth)
      : null,
  );
  const [viewportWidth, setViewportWidth] = createSignal(
    typeof window !== "undefined" ? window.innerWidth : 0,
  );
  const [workbenchLayout, setWorkbenchLayout] =
    createSignal<WorkbenchLayout>("hidden");
  const [draggingLeftResize, setDraggingLeftResize] = createSignal(false);
  const [dismissedWatcherErrorKey, setDismissedWatcherErrorKey] = createSignal<
    string | null
  >(null);
  const [watcherDetailsOpen, setWatcherDetailsOpen] = createSignal(false);
  const visibleWatcherError = createMemo(() => {
    const status = p.client.configWatcherStatus?.();
    if (!status || status.active || !status.error) return null;
    const configPath = status.config_path ?? null;
    const key = `${configPath ?? ""}\0${status.error}`;
    if (dismissedWatcherErrorKey() === key) return null;
    return {
      key,
      configPath,
      error: status.error,
    };
  });
  createEffect(() => {
    const status = p.client.configWatcherStatus?.();
    if (!status || status.active || !status.error) {
      setDismissedWatcherErrorKey(null);
      setWatcherDetailsOpen(false);
    }
  });
  let shellEl: HTMLDivElement | undefined;
  let sidebarEl: HTMLElement | undefined;
  const [sidebarNode, setSidebarNode] = createSignal<HTMLElement | undefined>(
    undefined,
  );
  const [measuredLeftSidebarWidth, setMeasuredLeftSidebarWidth] = createSignal<
    number | null
  >(null);
  const [dragLeftSidebarWidth, setDragLeftSidebarWidth] = createSignal<
    number | null
  >(null);
  let stopLeftResizeDrag: (() => void) | undefined;

  createEffect(() => {
    const el = sidebarNode();
    if (!side() || !el) return;
    const syncWidth = () => {
      const w = Math.round(el.getBoundingClientRect().width);
      if (w > 0) setMeasuredLeftSidebarWidth(w);
    };
    syncWidth();
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        syncWidth();
      });
      ro.observe(el);
    }
    onCleanup(() => {
      ro?.disconnect();
    });
  });

  const isSplitOpen = createMemo(
    () => !!current() && workbenchLayout() === "split",
  );
  function currentDividerWidth(splitOpen: boolean): number {
    let total = measureHorizontalLayoutWidth(
      shellEl?.querySelector("[data-left-sidebar-resizer]"),
    );
    if (splitOpen) {
      total += measureHorizontalLayoutWidth(
        shellEl?.querySelector("[data-workbench-resizer]"),
      );
    }
    return total;
  }
  function clampRenderedLeftSidebarWidth(
    width: number,
    vw = viewportWidth(),
  ): number {
    const splitOpen = isSplitOpen();
    return clampLeftSidebarWidth(width, {
      viewportWidth: vw,
      splitOpen,
      dividerWidth: currentDividerWidth(splitOpen),
    });
  }
  const effectiveLeftSidebarWidth = createMemo(() => {
    const lw = leftSidebarWidth();
    if (lw === null) return null;
    // Track side() so divider measurement stays reactive when sidebar toggles.
    side();
    return clampRenderedLeftSidebarWidth(lw, viewportWidth());
  });
  const liveLeftSidebarAriaValueNow = createMemo(() => {
    const dragW = dragLeftSidebarWidth();
    if (dragW !== null) return Math.round(dragW);
    const eff = effectiveLeftSidebarWidth();
    if (eff !== null) return Math.round(eff);
    const measured = measuredLeftSidebarWidth();
    if (measured !== null && measured > 0) return measured;
    return clampRenderedLeftSidebarWidth(239, viewportWidth());
  });
  const shellStyle = createMemo(() => {
    const base = { ...themeStyle() };
    const lw = effectiveLeftSidebarWidth();
    if (lw !== null) {
      base["--left-sidebar-width"] = `${lw}px`;
    }
    return base;
  });

  const [hoverPreview, setHoverPreview] = createSignal<{
    sessionId: string;
    anchor: HTMLElement;
  } | null>(null);
  const [hoverPreviewPos, setHoverPreviewPos] = createSignal<{
    left: number;
    top: number;
    maxHeight: number;
  }>({ left: 12, top: 44, maxHeight: 400 });
  let hoverPreviewTimer: number | undefined;
  let hoverPreviewCloseTimer: number | undefined;
  const [hoverPreviewCardEl, setHoverPreviewCardEl] = createSignal<
    HTMLDivElement | undefined
  >(undefined);

  const hoveredPreviewSession = createMemo(() => {
    const cur = hoverPreview();
    if (!cur) return undefined;
    return c.sessions().find((s) => s.id === cur.sessionId);
  });

  function cancelHoverPreviewClose() {
    clearTimeout(hoverPreviewCloseTimer);
    hoverPreviewCloseTimer = undefined;
  }

  function dismissHoverPreview() {
    clearTimeout(hoverPreviewTimer);
    hoverPreviewTimer = undefined;
    cancelHoverPreviewClose();
    setHoverPreview(null);
  }

  function scheduleHoverPreviewDismiss() {
    clearTimeout(hoverPreviewTimer);
    hoverPreviewTimer = undefined;
    if (!hoverPreview()) return;
    cancelHoverPreviewClose();
    hoverPreviewCloseTimer = window.setTimeout(() => {
      hoverPreviewCloseTimer = undefined;
      setHoverPreview(null);
    }, HOVER_PREVIEW_CLOSE_DELAY_MS);
  }

  function computeHoverPreviewPosition(
    anchor: HTMLElement,
    cardEl?: HTMLElement,
  ): { left: number; top: number; maxHeight: number } {
    const rect = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const marginX = 12;
    const marginBottom = 12;
    const marginTop = vh >= 240 ? 44 : 8;
    const maxHeight = Math.max(80, vh - marginTop - marginBottom);
    const cardWidth = cardEl
      ? Math.ceil(cardEl.getBoundingClientRect().width)
      : Math.min(HOVER_PREVIEW_WIDTH, Math.max(120, vw - marginX * 2));
    const cardHeight = cardEl
      ? Math.min(maxHeight, Math.ceil(cardEl.getBoundingClientRect().height))
      : Math.min(maxHeight, 120);
    const left = Math.max(
      marginX,
      Math.min(Math.round(rect.right + 10), vw - cardWidth - marginX),
    );
    const top = Math.max(
      marginTop,
      Math.min(Math.round(rect.top - 4), vh - cardHeight - marginBottom),
    );
    return { left, top, maxHeight };
  }

  function repositionHoverPreview() {
    const cur = hoverPreview();
    if (!cur) return;
    if (!cur.anchor.isConnected) {
      dismissHoverPreview();
      return;
    }
    const next = computeHoverPreviewPosition(cur.anchor, hoverPreviewCardEl());
    setHoverPreviewPos((prev) =>
      prev.left === next.left &&
      prev.top === next.top &&
      prev.maxHeight === next.maxHeight
        ? prev
        : next,
    );
  }

  createEffect(() => {
    const target = hoverPreview();
    const card = hoverPreviewCardEl();
    if (!target || !card || !hoveredPreviewSession()) return;
    repositionHoverPreview();
    const raf = requestAnimationFrame(repositionHoverPreview);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        repositionHoverPreview();
      });
      ro.observe(card);
    }
    const onViewportChange = () => repositionHoverPreview();
    window.addEventListener("resize", onViewportChange);
    onCleanup(() => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", onViewportChange);
    });
  });

  function scheduleHoverPreview(sessionId: string, rowEl: HTMLElement) {
    clearTimeout(hoverPreviewTimer);
    cancelHoverPreviewClose();
    if (draggingLeftResize() || renamingId() === sessionId || ctxMenu()) {
      setHoverPreview(null);
      return;
    }
    if (hoverPreview()?.sessionId === sessionId) {
      return;
    }
    hoverPreviewTimer = window.setTimeout(() => {
      hoverPreviewTimer = undefined;
      if (
        draggingLeftResize() ||
        renamingId() === sessionId ||
        !rowEl.isConnected
      ) {
        return;
      }
      setHoverPreviewPos(computeHoverPreviewPosition(rowEl));
      setHoverPreview({ sessionId, anchor: rowEl });
    }, HOVER_PREVIEW_DELAY_MS);
  }

  function startLeftResize(e: PointerEvent) {
    if (e.button !== 0 || !shellEl || !sidebarEl) return;
    dismissHoverPreview();
    stopLeftResizeDrag?.();
    const resizerEl = e.currentTarget as HTMLElement | null;
    const pointerId = e.pointerId;
    try {
      resizerEl?.setPointerCapture(pointerId);
    } catch {
      // Synthetic or non-capturable pointer events may throw.
    }

    const startWidth = sidebarEl.getBoundingClientRect().width;
    const startX = e.clientX;
    let pendingWidth: number | null = null;
    let committedWidth = clampRenderedLeftSidebarWidth(
      startWidth,
      window.innerWidth,
    );
    let hasDragged = false;
    let rafId = 0;

    shellEl.dataset.resizing = "true";
    shellEl.style.setProperty("--left-sidebar-width", `${committedWidth}px`);
    setDragLeftSidebarWidth(committedWidth);
    setDraggingLeftResize(true);

    const applyWidth = (width: number) => {
      shellEl?.style.setProperty("--left-sidebar-width", `${width}px`);
      committedWidth = width;
      setDragLeftSidebarWidth(width);
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.isTrusted && ev.buttons === 0) {
        finish();
        return;
      }
      const delta = ev.clientX - startX;
      if (delta === 0 && !hasDragged) return;
      hasDragged = true;
      pendingWidth = clampRenderedLeftSidebarWidth(
        startWidth + delta,
        window.innerWidth,
      );
      if (!rafId) {
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (pendingWidth !== null) {
            applyWidth(pendingWidth);
            pendingWidth = null;
          }
        });
      }
    };

    const finish = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (pendingWidth !== null) {
        applyWidth(pendingWidth);
        pendingWidth = null;
      }
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      resizerEl?.removeEventListener("lostpointercapture", finish);
      try {
        if (resizerEl?.hasPointerCapture?.(pointerId)) {
          resizerEl.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if element is detached or capture was already released.
      }
      if (shellEl) {
        delete shellEl.dataset.resizing;
      }
      stopLeftResizeDrag = undefined;
      setDragLeftSidebarWidth(null);
      if (draggingLeftResize()) {
        setDraggingLeftResize(false);
        if (hasDragged) {
          setLeftSidebarWidth(committedWidth);
          persist(LEFT_SIDEBAR_STORAGE_KEY, committedWidth);
        } else {
          const eff = effectiveLeftSidebarWidth();
          if (eff !== null) {
            shellEl?.style.setProperty("--left-sidebar-width", `${eff}px`);
          } else {
            shellEl?.style.removeProperty("--left-sidebar-width");
          }
        }
        window.dispatchEvent(new CustomEvent("pt-resize-end"));
      }
    };

    stopLeftResizeDrag = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    resizerEl?.addEventListener("lostpointercapture", finish);
    e.preventDefault();
  }

  function sessionHostOffline(x: Session): { offline: boolean; detail: string } {
    const hId = hostIdOfSession(x);
    if (hId === "local") return { offline: false, detail: "" };
    const host = c.hosts?.().find((h) => h.host_id === hId);
    const state = host?.connection_state ?? "disconnected";
    if (state === "connected") return { offline: false, detail: "" };
    return {
      offline: true,
      detail: `SSH · ${hostLabelOf(hId, x.host)} · ${hostState(host)}`,
    };
  }
  function renderSessionStatus(x: Session, snoozed = false) {
    const hostStatus = () => sessionHostOffline(x);
    const label = () => {
      if (hostStatus().offline) return hostStatus().detail;
      const badge = sessionStatusBadge(x);
      if (badge) return badge.label;
      if (snoozed) return "Snoozed";
      return undefined;
    };
    return (
      <span
        class="state"
        role={label() ? "img" : undefined}
        aria-label={label()}
        aria-hidden={label() ? undefined : "true"}
      >
        {hostStatus().offline || x.disconnected ? (
          <WifiOff />
        ) : x.error ? (
          <CircleAlert class="error" />
        ) : x.waiting ? (
          <CircleHelp class="gold" />
        ) : isSessionTurnInFlight(x) ? (
          <LoaderCircle class="spin" />
        ) : x.hasActiveJobs ? (
          <span
            class="state-jobs-dots"
            data-jobs-indicator
            aria-hidden="true"
          >
            <span />
            <span />
            <span />
          </span>
        ) : x.unread ? (
          <i />
        ) : snoozed ? (
          <Clock />
        ) : null}
      </span>
    );
  }
  function renderSessionDraftBadge(x: Session) {
    return (
      <Show when={x.isDraft || hasUnsentDraft(x.id)}>
        <span
          class="draft-badge"
          data-draft-indicator
          role="img"
          title="Unsent draft"
          aria-label="Unsent draft"
        >
          <Pencil />
        </span>
      </Show>
    );
  }
  function resetLeftSidebarWidth() {
    setLeftSidebarWidth(null);
    setDragLeftSidebarWidth(null);
    shellEl?.style.removeProperty("--left-sidebar-width");
    try {
      localStorage.removeItem("pt:" + LEFT_SIDEBAR_STORAGE_KEY);
    } catch {
      // Storage may be unavailable.
    }
    if (sidebarEl) {
      const w = Math.round(sidebarEl.getBoundingClientRect().width);
      if (w > 0) setMeasuredLeftSidebarWidth(w);
    }
    window.dispatchEvent(new CustomEvent("pt-resize-end"));
  }

  function onLeftResizeKeyDown(e: KeyboardEvent) {
    if (!shellEl || !sidebarEl) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    e.stopPropagation();
    const currentWidth =
      effectiveLeftSidebarWidth() ??
      Math.round(sidebarEl.getBoundingClientRect().width);
    const step = e.shiftKey ? 48 : 20;
    const delta = e.key === "ArrowRight" ? step : -step;
    const nextWidth = clampRenderedLeftSidebarWidth(
      currentWidth + delta,
      window.innerWidth,
    );
    setLeftSidebarWidth(nextWidth);
    shellEl.style.setProperty("--left-sidebar-width", `${nextWidth}px`);
    persist(LEFT_SIDEBAR_STORAGE_KEY, nextWidth);
    window.dispatchEvent(new CustomEvent("pt-resize-end"));
  }

  function hostState(host?: HostSummary) {
    return [host?.connection_state ?? "disconnected", host?.last_error]
      .filter(Boolean)
      .join(" · ");
  }
  let nextSshWriteId = 0;
  let sshFormInstanceId = 0;
  let activeSshWrite: { id: number; formInstanceId: number } | undefined;
  let failedSshWrite: { id: number; formInstanceId: number } | undefined;
  function cancelSshHostSave() {
    const write =
      activeSshWrite?.formInstanceId === sshFormInstanceId
        ? activeSshWrite
        : failedSshWrite?.formInstanceId === sshFormInstanceId
          ? failedSshWrite
          : undefined;
    if (!write) return;
    if (activeSshWrite?.id === write.id) activeSshWrite = undefined;
    if (failedSshWrite?.id === write.id) failedSshWrite = undefined;
    c.cancelPrefWrite?.("ssh_hosts", write.id);
  }
  function clearSshHostForm() {
    sshFormInstanceId += 1;
    if (failedSshWrite !== undefined) {
      c.cancelPrefWrite?.("ssh_hosts", failedSshWrite.id);
      failedSshWrite = undefined;
    }
    setHostNote("");
    setArmedRemoveHost(null);
    setEditingHost("");
    setHostAlias("");
  }
  function manageHosts(alias = "", fromPicker = false) {
    if (fromPicker) {
      clearSshHostForm();
      setReturnToPicker(true);
      setModal("SSH Hosts");
    } else dialog("SSH Hosts");
    setEditingHost(alias);
    setHostAlias(alias);
    queueMicrotask(() =>
      shellEl?.querySelector<HTMLInputElement>("[data-host-select-form] input")?.select(),
    );
  }
  function resumePicker(host = pickerHost()) {
    clearSshHostForm();
    setReturnToPicker(false);
    setModal("Open project");
    selectPickerHost(sshHosts().some(h => "ssh:" + h.alias === host) ? host : "local");
  }
  function fetchHistory(text: string) {
    const seq = ++historySeq;
    setHistoryNote("");
    if (!c.history) {
      setHistoryRows([]);
      setHistoryLoading(false);
      return;
    }
    setHistoryLoading(true);
    void c
      .history(text)
      .then((rows) => {
        if (seq === historySeq) {
          setHistoryRows(rows);
          setHistoryLoading(false);
        }
      })
      .catch((e) => {
        if (seq === historySeq) {
          setHistoryRows([]);
          setHistoryNote(formatError(e));
          setHistoryLoading(false);
        }
      });
  }
  function historicalMatches() {
    const working = new Set(c.sessions().map((x) => x.id));
    return historyRows().filter(
      (entry) =>
        !entry.is_live &&
        !working.has(entry.host_id + ":" + entry.session_id),
    );
  }
  async function saveHosts(hosts: SshHostInput[]) {
    if (!c.configure) {
      setHostNote("Host configuration unavailable");
      return;
    }
    if (savingHosts()) return;
    if (failedSshWrite !== undefined) {
      c.cancelPrefWrite?.("ssh_hosts", failedSshWrite.id);
      failedSshWrite = undefined;
    }
    const writeId = ++nextSshWriteId;
    const formInstanceId = sshFormInstanceId;
    activeSshWrite = { id: writeId, formInstanceId };
    setSavingHosts(true);
    setHostNote("");
    try {
      await c.configure(hosts, { writeId });
      if (activeSshWrite?.id !== writeId) return false;
      activeSshWrite = undefined;
      if (modal() === "SSH Hosts" && formInstanceId === sshFormInstanceId) {
        setHostAlias("");
        setHostNote("Saved");
        return true;
      }
      return false;
    } catch (e) {
      if (activeSshWrite?.id === writeId) {
        activeSshWrite = undefined;
        if (modal() === "SSH Hosts" && formInstanceId === sshFormInstanceId) {
          failedSshWrite = { id: writeId, formInstanceId };
          setHostNote(formatError(e));
        }
      }
    } finally {
      setSavingHosts(false);
    }
  }
  function HostForm() {
    let mounted = true;
    onCleanup(() => {
      mounted = false;
    });
    return (
      <>
        <form
          class="row host-form"
          data-host-select-form
          onSubmit={async (e) => {
            e.preventDefault();
            const alias = hostAlias().trim();
            if (!alias || savingHosts()) return;
            const hosts = sshHosts();
            const original = editingHost();
            if (alias !== original && hosts.some(h => h.alias === alias)) {
              setHostNote("This SSH host already exists.");
              return;
            }
            const next = original && hosts.some(h => h.alias === original)
              ? hosts.map(h => h.alias === original ? { ...h, alias } : h)
              : [...hosts, { alias }];
            if (!(await saveHosts(next)) || !mounted) return;
            setEditingHost("");
            setArmedRemoveHost(null);
            if (returnToPicker()) resumePicker("ssh:" + alias);
          }}
        >
          <input
            class="fill"
            aria-label="SSH host alias"
            placeholder="SSH host alias (e.g. prod-box)"
            value={hostAlias()}
            disabled={savingHosts()}
            onInput={(e) => setHostAlias(e.currentTarget.value)}
          />
          <button type="submit" class="primary" disabled={savingHosts() || !hostAlias().trim()}>
            {savingHosts() ? "Connecting…" : editingHost() ? "Save" : "Add host"}
          </button>
          <Show when={editingHost()}>
            <button
              type="button"
              data-host-cancel-edit
              onClick={() => {
                cancelSshHostSave();
                setEditingHost("");
                setHostAlias("");
                setHostNote("");
              }}
            >
              Cancel
            </button>
          </Show>
        </form>
        <Show when={hostNote()}>
          <small class="host-form-note" role="status">{hostNote()}</small>
        </Show>
      </>
    );
  }
  async function resumeHistory(entry: HistoricalSessionEntry) {
    try {
      if (!c.resume) throw Error("Resume unavailable");
      const key = await c.resume(entry.host_id, entry.session_id);
      go(key);
    } catch (e) {
      dialog();
      note(formatError(e), 8000);
    }
  }
  async function jumpToSearchHit(hit: ConversationSearchHit) {
    const targetKey =
      hit.session_key && hit.session_key.includes(":")
        ? hit.session_key
        : `local:${hit.session_id}`;
    const existing = c.sessions().find((s) => s.id === targetKey);
    requestTranscriptJump({
      sessionKey: targetKey,
      turnIndex: hit.turn_index,
      promptId: hit.prompt_id ?? undefined,
      role: hit.role || undefined,
      matchedText: hit.matched_text,
    });
    if (existing) {
      go(existing.id);
      return;
    }
    const projectName =
      hit.project_cwd.replace(/\/+$/, "").split("/").pop() || hit.project_cwd;
    await resumeHistory({
      host_id: "local",
      session_id: hit.session_id,
      project_path: hit.project_cwd,
      project_name: projectName,
      title: hit.title,
      starred: false,
      is_live: false,
    });
  }
  const [navStack, setNavStack] = createSignal<string[]>([]),
    [navIndex, setNavIndex] = createSignal(-1);
  let api: StripActions,
    timer: number | undefined,
    armedAt = 0,
    armedGuardId = "";
  function recentVisited(accept: (sid: string) => boolean): string | undefined {
    const stack = navStack();
    for (let k = Math.min(navIndex(), stack.length - 1); k >= 0; k -= 1) {
      if (accept(stack[k])) return stack[k];
    }
    for (let k = stack.length - 1; k > navIndex(); k -= 1) {
      if (accept(stack[k])) return stack[k];
    }
    return undefined;
  }
  /** Append to the visited-session trail, dropping the redo tail on a new move. */
  function pushHistory(next: string, prev?: string) {
    let stack = navStack(),
      index = navIndex();
    if (stack.length === 0) {
      stack = prev ? [prev] : [];
      index = stack.length - 1;
    } else if (prev && stack[index] !== prev) {
      stack = [...stack.slice(0, index + 1), prev].slice(-100);
      index = stack.length - 1;
    }
    if (next && next !== stack[index]) {
      stack = [...stack.slice(0, index + 1), next].slice(-100);
      index = stack.length - 1;
    }
    setNavStack(stack);
    setNavIndex(index);
  }
  /** Index of the nearest still-live session one step back (-1) or forward (1). */
  function navTargetIndex(step: -1 | 1): number {
    const stack = navStack(),
      active = current()?.id,
      live = c.sessions();
    for (let k = navIndex() + step; k >= 0 && k < stack.length; k += step) {
      if (stack[k] !== active && live.some((r) => r.id === stack[k])) return k;
    }
    return -1;
  }
  const canBack = createMemo(() => navTargetIndex(-1) >= 0),
    canForward = createMemo(() => navTargetIndex(1) >= 0);
  // The macOS overlay title bar draws its traffic lights over the webview.
  const macOverlay = isMacDesktopOverlay();
  let toastOwnerId = "";
  function clear() {
    clearTimeout(timer);
    arm(undefined);
    setConfirmAnchor(null);
    armBatch(undefined);
    notify("");
    allow("");
    toastOwnerId = "";
    armedGuardId = "";
  }
  function findVisibleArchiveButton(sessionId: string): HTMLElement | null {
    if (!shellEl) return null;
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(sessionId)
        : sessionId.replace(/(["\\])/g, "\\$1");
    const btn = shellEl.querySelector<HTMLElement>(
      `[data-session-id="${escaped}"] > .archive`,
    );
    if (!btn || !btn.isConnected) return null;
    const rect = btn.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 ? btn : null;
  }
  function updateConfirmPopoverPos() {
    const anchorEl = confirmAnchor();
    if (!anchorEl || !anchorEl.isConnected) return;
    const rect = anchorEl.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return;
    const pop = confirmPopoverEl();
    const popRect = pop?.getBoundingClientRect();
    const popW = popRect && popRect.width > 0 ? popRect.width : 220;
    const popH = popRect && popRect.height > 0 ? popRect.height : 26;
    const margin = 8;
    const gap = 6;
    let left = rect.right + gap;
    if (left + popW > window.innerWidth - margin) {
      left = rect.left - popW - gap;
    }
    left = Math.max(
      margin,
      Math.min(left, Math.max(margin, window.innerWidth - popW - margin)),
    );
    const rawTop = rect.top + (rect.height - popH) / 2;
    const top = Math.max(
      margin,
      Math.min(rawTop, Math.max(margin, window.innerHeight - popH - margin)),
    );
    setConfirmPopoverPos({ left: Math.round(left), top: Math.round(top) });
  }
  createEffect(() => {
    const armed = confirm();
    if (!armed || !armed.risk.activeRisk) return;
    const live = c.sessions().find((s) => s.id === armed.id);
    if (!live) return;
    const liveRisk = snapshotArchiveRisk(live, []);
    const narrowed = narrowArchiveActiveWork(armed.risk, liveRisk);
    if (narrowed === armed.risk) return;
    if (!narrowed.activeRisk && narrowed.dirtyFiles.length === 0) {
      const guardId = armed.id;
      clear();
      armedGuardId = guardId;
      return;
    }
    arm((cur) => {
      if (!cur || cur.id !== armed.id) return cur;
      const next = narrowArchiveActiveWork(cur.risk, liveRisk);
      return next === cur.risk ? cur : { ...cur, risk: next };
    });
  });
  createEffect(() => {
    const armedSession = confirm();
    const anchorEl = confirmAnchor();
    confirmPopoverEl();
    if (!armedSession || !anchorEl) return;
    updateConfirmPopoverPos();
    const raf = requestAnimationFrame(() => updateConfirmPopoverPos());
    const onViewportChange = () => updateConfirmPopoverPos();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        clear();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        target &&
        (anchorEl.contains(target) || confirmPopoverEl()?.contains(target))
      ) {
        return;
      }
      clear();
    };
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    onCleanup(() => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
    });
  });
  function note(t: string, ms = 5000) {
    clear();
    notify(t);
    timer = window.setTimeout(clear, ms);
  }
  const toastMessage = () => {
    const armed = confirm();
    if (armed && !confirmAnchor()) {
      const liveTitle =
        c.sessions().find((s) => s.id === armed.id)?.title ?? armed.title;
      return formatArchiveRiskToastText(liveTitle, armed.risk);
    }
    return alert();
  };
  let skipRestore = false;
  let preserveSettingsTabFocus = false;
  const settings = () =>
    modal() === "Appearance" ||
    modal() === "Notifications" ||
    modal() === "Shortcuts" ||
    modal() === "SSH Hosts" ||
    modal() === "Updates";
  function dialog(
    t = "",
    restoreFocus = true,
    opts?: { preserveTabFocus?: boolean },
  ) {
    if (t === "Search sessions") {
      stashTerminalSelectionForPalette(current()?.id);
      window.dispatchEvent(
        new CustomEvent("pt-palette-open", {
          detail: { sessionKey: current()?.id },
        }),
      );
    } else if (t === "") {
      queueMicrotask(() => {
        clearStashedTerminalSelection();
        window.dispatchEvent(new Event("pt-palette-close"));
      });
    } else {
      clearStashedTerminalSelection();
      window.dispatchEvent(new Event("pt-palette-close"));
    }
    clearSshHostForm();
    skipRestore = !restoreFocus;
    preserveSettingsTabFocus = Boolean(opts?.preserveTabFocus);
    setModal(t);
    if (t !== "Search sessions") setPaletteInitialQuery("");
    setRecordingAction(undefined);
    setRecordError("");
    setRecordConflict(null);
    setShortcutQuery("");
    search("");
    resetModalKbdIdx(0);
    setReturnToPicker(false);
    setRootsOpen(false);
    setRootsSaved(false);
    clear();
    if (t === "Archive") fetchHistory("");
    if (t === "Open project") loadProjectsForPicker();
    if (t === "Shortcuts" && !preserveSettingsTabFocus) {
      queueMicrotask(() => {
        if (modal() === "Shortcuts" && !preserveSettingsTabFocus) {
          shellEl
            ?.querySelector<HTMLElement>(".modal [data-shortcut-search]")
            ?.focus();
        }
      });
    }
  }
  async function archiveBatch(targetIds: string[]) {
    closeCtxMenu();
    if (pending()) return;
    const allTargets = c.sessions().filter((s) => targetIds.includes(s.id));
    const launchingDrafts = allTargets.filter((s) => s.isDraft && s.launching);
    if (launchingDrafts.length > 0) {
      note(
        launchingDrafts.length === 1
          ? "1 session is still starting — skipped."
          : launchingDrafts.length + " sessions are still starting — skipped.",
        4000,
      );
    }
    const targets = allTargets.filter((s) => !(s.isDraft && s.launching));
    if (!targets.length) return;
    if (targets.length === 1) {
      setSelected([]);
      return archive(targets[0]);
    }
    const orderedIds = targets.map((s) => s.id);
    const dirtyTargets = targets.filter(
      (s) => getDirtyFilesForSession(s.id).length > 0,
    );
    const nowConfirmIds = new Set(
      targets
        .filter(
          (s) =>
            needsArchiveConfirm(s) || getDirtyFilesForSession(s.id).length > 0,
        )
        .map((s) => s.id),
    );
    const armed = confirmBatch();
    if (nowConfirmIds.size > 0) {
      const sameTargets =
        !!armed &&
        armed.ids.length === orderedIds.length &&
        armed.ids.every((sid, i) => sid === orderedIds[i]);
      const allConfirmCovered =
        !!armed && [...nowConfirmIds].every((sid) => armed.confirmIds.has(sid));
      if (!sameTargets || !allConfirmCovered) {
        const runningCount = targets.filter(needsArchiveConfirm).length;
        const details = [
          ...(runningCount > 0 ? [`${runningCount} running`] : []),
          ...(dirtyTargets.length > 0
            ? [`${dirtyTargets.length} with unsaved files`]
            : []),
        ].join(", ");
        note(
          "Stop and archive " +
            targets.length +
            " sessions (" +
            (details || `${nowConfirmIds.size} active`) +
            ")?",
          6000,
        );
        armBatch({ ids: orderedIds, confirmIds: nowConfirmIds });
        armedAt = performance.now();
        return;
      }
      if (performance.now() - armedAt < 400) return;
    }
    const authorizedIds = armed?.confirmIds ?? new Set<string>();
    const removing = new Set(orderedIds);
    const wasCurrentRemoved = !!current() && removing.has(current()!.id);
    const rows = c.sessions();
    const fallbackNext =
      recentVisited((v) => !removing.has(v) && rows.some((r) => r.id === v)) ??
      visibleSessions().find((r) => !removing.has(r.id))?.id ??
      "";
    clear();
    stop(targets[0].id);
    targets.forEach((toolTarget) => {
      asyncArchiveFailures.delete(toolTarget.id);
    });
    markArchivePending(orderedIds);
    // Each call drops its own row before its first await, so the sidebar empties right away
    // even when a daemon is slow to shut down.
    const archival = targets.map((target) =>
      c.archive(target.id, authorizedIds.has(target.id)),
    );
    if (wasCurrentRemoved) go(fallbackNext);
    let stoppedCount = 0;
    let stoppingCount = 0;
    let restoredCount = 0;
    let lastArchivedId = "";
    let firstError = "";
    try {
      const results = await Promise.allSettled(archival);
      results.forEach((result, index) => {
        const targetId = targets[index].id;
        if (result.status === "fulfilled") {
          if (result.value === "restored") {
            clearArchivePending([targetId]);
            restoredCount += 1;
          } else {
            lastArchivedId = targetId;
            if (result.value === "stopping") stoppingCount += 1;
            else {
              stoppedCount += 1;
              clearArchivePending([targetId]);
              unsnoozeSession(targetId);
              clearSessionFileBuffers(targetId);
            }
          }
        } else {
          clearArchivePending([targetId]);
          if (!firstError) firstError = formatError(result.reason);
        }
      });
      setSelected((prev) =>
        prev.filter((sid) => c.sessions().some((r) => r.id === sid)),
      );
      if (
        wasCurrentRemoved &&
        (!id() ||
          removing.has(id()) ||
          !c.sessions().some((r) => r.id === id()))
      ) {
        go(fallbackNext);
      }
      const failedTarget = targets.find((t) =>
        asyncArchiveFailures.has(t.id),
      );
      const archivedCount = stoppedCount + stoppingCount;
      const restoredSuffix =
        restoredCount > 0 ? " (" + restoredCount + " restored)" : "";
      if (firstError) {
        const progress =
          stoppingCount > 0
            ? "Archived " +
              stoppedCount +
              "/" +
              targets.length +
              " (" +
              stoppingCount +
              " stopping)"
            : "Archived " + stoppedCount + "/" + targets.length + " sessions";
        note(progress + restoredSuffix + ". " + firstError, 10000);
      } else if (failedTarget) {
        note(
          "Could not stop “" +
            (failedTarget.title || "session") +
            "”. " +
            asyncArchiveFailures.get(failedTarget.id),
          10000,
        );
      } else if (archivedCount === 0) {
        clear();
      } else if (archivedCount === 1) {
        const only = targets.find((t) => t.id === lastArchivedId);
        if (stoppingCount === 1) {
          note(
            "Stopping and archiving “" +
              (only?.title || "session") +
              "”…" +
              restoredSuffix,
          );
        } else {
          note("Archived “" + (only?.title || "session") + "”" + restoredSuffix);
        }
        toastOwnerId = lastArchivedId;
        allow(lastArchivedId);
      } else {
        note(
          (stoppingCount > 0
            ? "Stopping and archiving " + archivedCount + " sessions…"
            : "Archived " + stoppedCount + " sessions") + restoredSuffix,
        );
      }
    } finally {
      stop("");
    }
  }
  function closeCtxMenu() {
    const menu = ctxMenu();
    if (menu?.temporarySelection) {
      setSelected([]);
    }
    setCtxMenu(null);
  }
  function onSessionClick(e: MouseEvent, x: Session) {
    closeCtxMenu();
    if (e.shiftKey) {
      e.preventDefault();
      const list = visibleSessions();
      const baseId = anchor() || current()?.id || x.id;
      const a = list.findIndex((s) => s.id === baseId);
      const b = list.findIndex((s) => s.id === x.id);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        setSelected(list.slice(lo, hi + 1).map((s) => s.id));
        if (!anchor()) setAnchor(baseId);
      } else {
        setSelected([x.id]);
        setAnchor(x.id);
      }
      return;
    }
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      const seed = selected().length
        ? selected()
        : current()
          ? [current()!.id]
          : [];
      const next = seed.includes(x.id)
        ? seed.filter((sid) => sid !== x.id)
        : [...seed, x.id];
      setSelected(next);
      setAnchor(x.id);
      return;
    }
    setSelected([]);
    setAnchor(x.id);
    go(x.id, { autoResume: true });
  }
  function openSessionMenuFromElement(
    rowEl: HTMLElement,
    x: Session,
    coords?: { x: number; y: number },
  ) {
    const cur = selected();
    const targetIds =
      cur.length > 0 && cur.includes(x.id) ? cur : [x.id];
    const temporarySelection = !cur.includes(x.id);
    if (temporarySelection) {
      setSelected([x.id]);
      setAnchor(x.id);
    }
    setProjMenu(null);
    const invokerEl =
      rowEl.querySelector<HTMLButtonElement>(":scope > button.fill") ?? rowEl;
    const rect = invokerEl.getBoundingClientRect();
    setCtxMenu({
      x: coords?.x ?? Math.round(rect.left + 12),
      y: coords?.y ?? Math.round(rect.bottom + 2),
      ids: targetIds,
      invoker: invokerEl,
      temporarySelection,
    });
  }
  function onSessionContextMenu(e: MouseEvent, x: Session) {
    e.preventDefault();
    if (e.currentTarget instanceof HTMLElement) {
      openSessionMenuFromElement(e.currentTarget, x, {
        x: e.clientX,
        y: e.clientY,
      });
    }
  }
  function go(next: string, opts?: { autoResume?: boolean }) {
    if (opts?.autoResume && next) {
      setAutoResumeIntent({ id: next, seq: ++autoResumeSeq });
    } else {
      setAutoResumeIntent(null);
    }
    pushHistory(next, current()?.id);
    choose(next);
    persist("last", next);
    dialog("", false);
  }
  /** Walk the visited trail without recording it as new navigation. */
  function navigate(step: -1 | 1) {
    const stack = navStack();
    if (!stack.length) {
      const active = current()?.id;
      if (active) {
        setNavStack([active]);
        setNavIndex(0);
      }
      return;
    }
    const k = navTargetIndex(step);
    if (k < 0) return;
    const target = stack[k];
    setAutoResumeIntent(null);
    setNavIndex(k);
    choose(target);
    persist("last", target);
    dialog("", false);
  }
  async function archive(x: Session, anchorEl?: HTMLElement | null) {
    if (pending()) return;
    const liveSession = c.sessions().find((s) => s.id === x.id) ?? x;
    if (liveSession.isDraft && liveSession.launching) {
      note("Session is still starting — wait a moment before archiving.", 4000);
      return;
    }
    const dirtyFileKeys = getDirtyFileKeysForSession(liveSession.id);
    const nowRisk = snapshotArchiveRisk(liveSession, dirtyFileKeys);
    const armed = confirm();
    const isArmed = armed?.id === liveSession.id;
    if (isArmed && performance.now() - armedAt < 400) return;
    const needsConfirm = nowRisk.activeRisk || nowRisk.dirtyFiles.length > 0;
    if (
      !isArmed &&
      !needsConfirm &&
      armedGuardId === liveSession.id &&
      performance.now() - armedAt < 400
    ) {
      return;
    }
    const unwarnedRisk =
      isArmed && hasUnwarnedArchiveRisk(armed.risk, nowRisk);
    if (needsConfirm && (!isArmed || unwarnedRisk)) {
      const resolvedAnchor =
        anchorEl && anchorEl.isConnected
          ? anchorEl
          : findVisibleArchiveButton(liveSession.id);
      if (
        nowRisk.activeRisk &&
        nowRisk.dirtyFiles.length === 0 &&
        resolvedAnchor
      ) {
        dismissHoverPreview();
        clear();
        arm({ id: liveSession.id, title: liveSession.title, risk: nowRisk });
        setConfirmAnchor(resolvedAnchor);
        armedAt = performance.now();
        armedGuardId = liveSession.id;
        timer = window.setTimeout(clear, 4000);
        return;
      }
      const message = formatArchiveRiskToastText(liveSession.title, nowRisk);
      note(message, nowRisk.dirtyFiles.length > 0 ? 5000 : 4000);
      arm({ id: liveSession.id, title: liveSession.title, risk: nowRisk });
      setConfirmAnchor(null);
      armedAt = performance.now();
      armedGuardId = liveSession.id;
      return;
    }
    const confirmedActiveWork =
      isArmed &&
      armed.risk.activeRisk &&
      nowRisk.activeRisk &&
      !hasUnwarnedActiveWork(armed.risk, nowRisk);
    clear();
    stop(liveSession.id);
    asyncArchiveFailures.delete(liveSession.id);
    const was = current()?.id === liveSession.id,
      rows = visibleSessions(),
      idx = rows.findIndex((r) => r.id === liveSession.id);
    const next =
      recentVisited((v) => v !== liveSession.id && c.sessions().some((r) => r.id === v)) ??
      (idx >= 0 ? rows[idx + 1]?.id ?? rows[idx - 1]?.id : rows[0]?.id);
    // The archive call drops the row locally before its first await, so switch panes now
    // instead of waiting for the daemon to finish shutting down.
    markArchivePending([liveSession.id]);
    const archival = c.archive(liveSession.id, confirmedActiveWork);
    if (was) go(next ?? "");
    try {
      const outcome = await archival;
      if (outcome === "restored") {
        clearArchivePending([liveSession.id]);
        clear();
      } else if (outcome === "stopping") {
        note("Stopping and archiving “" + liveSession.title + "”…");
        toastOwnerId = liveSession.id;
        allow(liveSession.id);
      } else {
        clearArchivePending([liveSession.id]);
        unsnoozeSession(liveSession.id);
        clearSessionFileBuffers(liveSession.id);
        note("Archived “" + liveSession.title + "”");
        toastOwnerId = liveSession.id;
        allow(liveSession.id);
      }
    } catch (e) {
      clearArchivePending([liveSession.id]);
      note(
        "Could not archive “" + liveSession.title + "”. " + formatError(e),
        10000,
      );
    } finally {
      stop("");
    }
  }
  async function restore(x: string) {
    try {
      await c.restore(x);
      if (undo() === x) clear();
      go(x);
    } catch (e) {
      dialog();
      note(formatError(e));
    }
  }
  function activeComposer() {
    return shellEl?.querySelector<HTMLElement>(
      '.pane.floating [data-composer], [data-pane="chat"]:not([hidden]) [data-composer], [data-composer]',
    );
  }
  function focusActiveComposer() {
    const applyFocus = () => {
      const target = activeComposer();
      if (!target) return false;
      target.focus();
      if (target.isContentEditable) {
        const r = document.createRange();
        r.selectNodeContents(target);
        r.collapse(false);
        const sel = getSelection();
        sel?.removeAllRanges();
        sel?.addRange(r);
      }
      return document.activeElement === target;
    };
    if (!applyFocus()) {
      requestAnimationFrame(() => {
        applyFocus();
      });
    }
  }
  function destinationFromSession(s?: Session): DraftDestination | null {
    if (!s || isScratchProject(s.projectPath, s.project)) return null;
    const hostId = hostIdOfSession(s);
    const projectPath = s.projectPath || s.project;
    if (!projectPath) return null;
    return {
      hostId,
      hostLabel: hostLabelOf(hostId, s.host),
      projectPath,
      projectName:
        s.project ||
        projectPath.split("/").filter(Boolean).at(-1) ||
        projectPath,
    };
  }
  function draftIsCompletelyEmpty(draftId: string): boolean {
    if (hasSessionDirtyOrSavingBuffers(draftId)) return false;
    const payload = getPromptDraft(draftId) ?? {
      parts: [],
      images: [],
    };
    return (
      payload.images.length === 0 &&
      !payload.parts.some((pt) =>
        typeof pt === "string" ? pt.trim().length > 0 : true,
      )
    );
  }
  function ensureGroupUnfolded(dest: DraftDestination) {
    const gKey =
      dest.hostId +
      "\0" +
      (dest.projectPath.replace(/\/+$/, "") || dest.projectName);
    if (fold().includes(gKey)) {
      const next = fold().filter((x) => x !== gKey);
      setFold(next);
      persist("fold", next);
    }
  }
  function startConversationInProject(dest: DraftDestination) {
    ensureGroupUnfolded(dest);
    const cur = current();
    if (
      cur?.isDraft &&
      !cur.launching &&
      hostIdOfSession(cur) === dest.hostId &&
      (cur.projectPath || cur.project) === dest.projectPath &&
      draftIsCompletelyEmpty(cur.id)
    ) {
      dialog("", false);
      focusActiveComposer();
      return;
    }
    if (c.createDraft) {
      const draftId = c.createDraft(dest);
      go(draftId);
      focusActiveComposer();
      return;
    }
    void c
      .start(dest.projectPath, dest.hostId === "local" ? "local" : dest.hostLabel)
      .then((newId) => {
        go(newId);
        focusActiveComposer();
      })
      .catch((e) => {
        dialog("", false);
        note(formatError(e));
      });
  }
  function pickProjectFromModal(dest: DraftDestination) {
    const cur = current();
    if (cur?.isDraft && !cur.launching) {
      if (c.retargetDraft?.(cur.id, dest)) {
        ensureGroupUnfolded(dest);
        dialog("", false);
        focusActiveComposer();
        return;
      }
    }
    startConversationInProject(dest);
  }
  function seedProjectsFromSessions(): ProjectCandidateEntry[] {
    const seen = new Set<string>();
    const seeded: ProjectCandidateEntry[] = [];
    for (const s of c.sessions()) {
      const dest = destinationFromSession(s);
      if (!dest) continue;
      const key = dest.hostId + "\0" + dest.projectPath.replace(/\/+$/, "");
      if (seen.has(key)) continue;
      seen.add(key);
      seeded.push({
        host_id: dest.hostId,
        remote_host_label: dest.hostId === "local" ? null : dest.hostLabel,
        project_path: dest.projectPath,
        project_name: dest.projectName,
        source: "active",
        last_used_at_ms: 1,
      });
    }
    return seeded;
  }
  function scrollPickerSelectionIntoView() {
    requestAnimationFrame(() => {
      pickerListEl
        ?.querySelector<HTMLElement>(".result.chosen, .result[data-kbd-focus='true']")
        ?.scrollIntoView({ block: "nearest" });
    });
  }
  function selectCurrentProjectIndex(items: ProjectCandidateEntry[]) {
    const cur = destinationFromSession(current());
    if (!cur) {
      resetModalKbdIdx(0);
      return;
    }
    const cleanCur = cur.projectPath.replace(/\/+$/, "");
    const idx = items
      .filter((p) => p.host_id === pickerHost())
      .findIndex((p) =>
        p.host_id === cur.hostId && p.project_path.replace(/\/+$/, "") === cleanCur,
      );
    resetModalKbdIdx(idx >= 0 ? idx : 0);
    scrollPickerSelectionIntoView();
  }
  function selectPickerHost(host: string) {
    setPickerHost(host);
    resetModalKbdIdx(0);
    setRootsOpen(false);
    document.querySelector<HTMLInputElement>(".picker-toolbar input")?.focus();
  }
  const remotePicker = () => pickerHost().startsWith("ssh:");
  const pickerHostError = () =>
    c.hosts?.().find((host) => host.host_id === pickerHost())?.last_error;
  createEffect(() => {
    const selected = pickerHost();
    if (selected === "local") return;
    if (sshHosts().some((h) => "ssh:" + h.alias === selected)) return;
    untrack(() => {
      setPickerHost("local");
      if (modal() === "Open project" || returnToPicker()) {
        search("");
        resetModalKbdIdx(0);
        setRootsOpen(false);
        if (modal() === "Open project") {
          selectCurrentProjectIndex(projectRows());
        }
      }
    });
  });
  function loadProjectsForPicker() {
    const activeHost = destinationFromSession(current())?.hostId;
    setPickerHost(activeHost && sshHosts().some(h => "ssh:" + h.alias === activeHost)
      ? activeHost : "local");
    const seeded = seedProjectsFromSessions();
    setProjectRows(seeded);
    selectCurrentProjectIndex(seeded);
    if (!c.projects) {
      setProjectsLoading(false);
      return;
    }
    const seq = ++projectSeq;
    setProjectsLoading(true);
    void c
      .projects()
      .then((res) => {
        if (seq !== projectSeq) return;
        setProjectRows(res.projects);
        setProjectRoots(res.roots);
        setRootsDraft(res.roots.join(", "));
        setProjectsLoading(false);
        if (!query().trim()) {
          selectCurrentProjectIndex(res.projects);
        } else {
          resetModalKbdIdx(0);
        }
      })
      .catch((e) => {
        if (seq === projectSeq) {
          setProjectsLoading(false);
          note(formatError(e));
        }
      });
  }
  type PickerOption = {
    dest: DraftDestination;
    source: string;
    isManual?: boolean;
  };
  const projectMatches = createMemo<PickerOption[]>(() => {
    const rawQ = query().trim();
    const q = rawQ.toLowerCase();
    const subseq = (needle: string, hay: string): boolean => {
      let pos = 0;
      for (const ch of needle) {
        const i = hay.indexOf(ch, pos);
        if (i < 0) return false;
        pos = i + 1;
      }
      return true;
    };
    const scored: Array<{ opt: PickerOption; score: number; idx: number }> = [];
    projectRows().forEach((item, idx) => {
      if (item.host_id !== pickerHost()) return;
      const hostLabel = hostLabelOf(
        item.host_id,
        item.remote_host_label ?? undefined,
      );
      const opt: PickerOption = {
        dest: {
          hostId: item.host_id,
          hostLabel,
          projectPath: item.project_path,
          projectName: item.project_name,
        },
        source: item.source,
      };
      if (!q) {
        scored.push({ opt, score: 0, idx });
        return;
      }
      const nameL = item.project_name.toLowerCase();
      const pathL = item.project_path.toLowerCase();
      const hostL = hostLabel.toLowerCase();
      const combined = `${nameL} ${pathL} ${hostL}`;
      let score = -1;
      if (nameL === q || pathL === q) score = 100;
      else if (nameL.startsWith(q)) score = 85;
      else if (nameL.includes(q)) score = 70;
      else if (pathL.includes(q)) score = 55;
      else if (combined.includes(q)) score = 45;
      else if (subseq(q, combined)) score = 25;
      if (score >= 0) scored.push({ opt, score, idx });
    });
    if (q) {
      scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
    }
    const list = scored.map((s) => s.opt);
    const looksLikePath =
      rawQ.startsWith("/") ||
      rawQ.startsWith("~/") ||
      rawQ.startsWith("./") ||
      rawQ.startsWith("../");
    if (looksLikePath) {
      const manualHost = pickerHost();
      const manualPath = rawQ;
      const cleanManual = manualPath.replace(/\/+$/, "") || "/";
      const dup = list.some(
        (x) =>
          x.dest.hostId === manualHost &&
          x.dest.projectPath.replace(/\/+$/, "") === cleanManual,
      );
      if (!dup) {
        const manualOpt: PickerOption = {
          dest: {
            hostId: manualHost,
            hostLabel: hostLabelOf(manualHost),
            projectPath: cleanManual,
            projectName:
              cleanManual.split("/").filter(Boolean).at(-1) || cleanManual,
          },
          source: "manual",
          isManual: true,
        };
        list.unshift(manualOpt);
      }
    }
    return list;
  });
  const matches = createMemo(() => {
    let list =
      modal() === "Archive"
        ? c.archived()
        : [...c.sessions()].sort(
            (a, b) =>
              Number(!!b.waiting) - Number(!!a.waiting) ||
              (a.warmUntil || Infinity) - (b.warmUntil || Infinity),
          );
    return list.filter((x) => {
      let src = [
          x.title,
          x.project,
          x.host,
          modal() === "Archive" ? x.answer : "",
        ]
          .join(" ")
          .toLowerCase(),
        pos = 0;
      return Array.from(query().toLowerCase()).every((ch) => {
        let i = src.indexOf(ch, pos);
        pos = i + 1;
        return i >= 0;
      });
    });
  });
  function commandContext(event?: KeyboardEvent): CommandContext {
    return {
      hasSession: !!current(),
      inEditable: isEditableTarget(
        event ? event.target : document.activeElement,
      ),
      modalOpen: !!modal() || hasOpenModal(),
      event,
    };
  }
  function act(a: Action) {
    executeCommand(a, commandContext());
  }
  function closeShellModal() {
    const action = record();
    if (returnToPicker()) return resumePicker();
    if (!action) return dialog();
    setRecordingAction(undefined);
    setRecordError("");
    setRecordConflict(null);
    document.querySelector<HTMLButtonElement>(
      `.modal .result[data-command-id="${CSS.escape(action)}"]`,
    )?.focus();
  }
  function modalKey(e: KeyboardEvent) {
    if (isImeEvent(e)) return;
    const a = record();
    if (a) {
      e.preventDefault();
      if (
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        (e.key === "Backspace" || e.key === "Delete")
      ) {
        unbind(a);
        setRecordingAction(undefined);
        setRecordError("");
        setRecordConflict(null);
        return;
      }
      let k = chordOf(e);
      if (k && !e.repeat) {
        if (rebind(a, k)) {
          setRecordingAction(undefined);
          setRecordError("");
          setRecordConflict(null);
        } else {
          const conflictId = findBindingConflict(a, k);
          const reserved = isReservedChord(k);
          const conflictTitle = reserved
            ? reservedChordTitle(k) || conflictId || ""
            : conflictId
              ? getCommand(conflictId)?.title || conflictId
              : "";
          setRecordError(
            conflictTitle
              ? reserved
                ? `${pretty(k)} is reserved for “${conflictTitle}”.`
                : `${pretty(k)} is already bound to “${conflictTitle}”.`
              : `${pretty(k)} cannot be bound.`,
          );
          setRecordConflict({
            action: a,
            chord: k,
            conflictId,
            conflictTitle,
            reserved,
            replaceable: !reserved && !!conflictId && isBuiltInCommand(conflictId),
          });
        }
      }
      return;
    }
    if (isSettingsModalOpen()) {
      const matched = matchCommand(e);
      if (
        matched &&
        (matched.id === "zoomIn" ||
          matched.id === "zoomOut" ||
          matched.id === "zoomReset")
      ) {
        if (dispatchCommandKey(e, commandContext(e))) return;
      }
    }
    if (
      e.target instanceof Element &&
      e.target.matches(".settings-tabs [role=tab]") &&
      (e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "Home" ||
        e.key === "End")
    ) {
      e.preventDefault();
      const idx = SETTINGS_TABS.findIndex((t) => t.id === modal());
      let nextIdx = idx < 0 ? 0 : idx;
      if (e.key === "Home") nextIdx = 0;
      else if (e.key === "End") nextIdx = SETTINGS_TABS.length - 1;
      else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        nextIdx = (nextIdx + 1) % SETTINGS_TABS.length;
      } else {
        nextIdx = (nextIdx - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
      }
      dialog(SETTINGS_TABS[nextIdx]!.id, true, { preserveTabFocus: true });
      shellEl?.querySelector<HTMLElement>(".settings-tabs [aria-selected=true]")?.focus();
      return;
    }
    if (e.key === "Enter" && e.target instanceof Element && e.target.matches("[data-modal-primary]")) {
      e.preventDefault();
      const opts = document.querySelectorAll<HTMLButtonElement>(".modal .result");
      (opts[modalKbdIdx()] ?? opts[0])?.click();
      return;
    }
    if (modal() === "Open project" || modal() === "Archive") {
      const inSecondaryInput =
        e.target instanceof HTMLElement &&
        !!e.target.closest("[data-roots-editor], [data-host-select]");
      if (!inSecondaryInput && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        const opts = Array.from(
          document.querySelectorAll<HTMLButtonElement>(".modal .result"),
        );
        if (opts.length) {
          e.preventDefault();
          const curIdx = Math.max(0, Math.min(modalKbdIdx(), opts.length - 1));
          const nextIdx =
            (curIdx + (e.key === "ArrowDown" ? 1 : -1) + opts.length) %
            opts.length;
          resetModalKbdIdx(nextIdx);
          opts[nextIdx]?.scrollIntoView({ block: "nearest" });
        }
      }
      return;
    }
  }
  function isSettingsModalOpen(): boolean {
    return SETTINGS_TABS.some((t) => t.id === modal());
  }
  function dispatchPaneFind(): boolean {
    return dispatchRegisteredPaneFind({
      sessionKey: current()?.id,
      defaultPane: defaultLayoutPane(),
    });
  }

  let lastMenuAccJson = "";
  createEffect(() => {
    const snapshot = menuAcceleratorsSnapshot();
    const json = JSON.stringify(snapshot);
    if (json === lastMenuAccJson) return;
    lastMenuAccJson = json;
    void c.syncMenuAccelerators?.(snapshot).catch(() => {});
  });

  function key(e: KeyboardEvent) {
    if (e.defaultPrevented || isImeEvent(e) || blockingAllInput()) return;
    if (hasOpenModal()) {
      if (isSettingsModalOpen() && !record()) {
        const matched = matchCommand(e);
        if (
          matched &&
          (matched.id === "zoomIn" ||
            matched.id === "zoomOut" ||
            matched.id === "zoomReset")
        ) {
          dispatchCommandKey(e, commandContext(e));
        }
      }
      return;
    }
    if (e.key === "Escape") {
      const hadHoverPreview = !!hoverPreview();
      dismissHoverPreview();
      if (hadHoverPreview) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (filterMenuOpen()) {
        e.preventDefault();
        e.stopPropagation();
        setFilterMenuOpen(false);
        filterTriggerEl?.focus();
        return;
      }
      if (ctxMenu() || projMenu()) {
        e.preventDefault();
        e.stopPropagation();
        const invoker = ctxMenu()?.invoker ?? projMenu()?.invoker ?? null;
        closeCtxMenu();
        setProjMenu(null);
        if (invoker && invoker.isConnected) {
          invoker.focus({ preventScroll: true });
        }
        return;
      }
      if (renamingId()) {
        e.preventDefault();
        e.stopPropagation();
        setRenamingId("");
        return;
      }
      if (confirm() || confirmBatch() || alert()) {
        e.preventDefault();
        e.stopPropagation();
        dialog("", true);
        return;
      }
      if (document.querySelector(".pin, .foot-pop, .diff-comment-form")) {
        return;
      }
      const closeFloatingBtn = document.querySelector<HTMLButtonElement>(
        "[data-floating-composer-close]",
      );
      if (closeFloatingBtn) {
        e.preventDefault();
        e.stopPropagation();
        closeFloatingBtn.click();
        return;
      }
      if (document.querySelector('[data-workbench-layout="full"]')) {
        e.preventDefault();
        e.stopPropagation();
        api?.action("zoom");
        return;
      }
      if (selected().length > 0) {
        e.preventDefault();
        setSelected([]);
      }
      return;
    }
    if (
      e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      /^Digit[1-9]$/.test(e.code)
    ) {
      e.preventDefault();
      const target = visibleSessions()[Number(e.code.slice(5)) - 1];
      if (target) go(target.id, { autoResume: true });
      return;
    }
    const inEditable = isEditableTarget(e.target);
    if (
      e.altKey &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      (e.code === "ArrowLeft" || e.code === "ArrowRight") &&
      !inEditable
    ) {
      e.preventDefault();
      executeCommand(
        e.code === "ArrowLeft" ? "back" : "forward",
        commandContext(e),
      );
      return;
    }
    if (isEditableEditingKey(e)) return;
    if (dispatchCommandKey(e, commandContext(e))) return;
    const composer = shouldTypeAnywhereToComposer(e);
    if (composer) {
      e.preventDefault();
      insertCharIntoComposer(composer, e.key);
    }
  }
  function availableComposerForAutoFocus(
    target: EventTarget | null,
  ): HTMLElement | null {
    if (
      blockingAllInput() ||
      modal() ||
      hasOpenModal() ||
      filterMenuOpen() ||
      ctxMenu() ||
      projMenu() ||
      renamingId()
    ) {
      return null;
    }
    if (document.body.classList.contains("pointing")) return null;
    if (isEditableTarget(target) || isEditableTarget(document.activeElement)) {
      return null;
    }
    const blockedSelector =
      '[role="menu"], [role="listbox"], [role="dialog"], .context-menu, .pt-select-menu, .foot-pop, .overview-popover, .pin, .interview, [data-interview-expanded], [data-interview-collapsed], .xterm, .terminal-pane, .cm-editor, .cm-content, .diff-viewer';
    const targetEl = target instanceof Element ? target : null;
    const activeEl =
      document.activeElement instanceof Element ? document.activeElement : null;
    if (
      targetEl?.closest(blockedSelector) ||
      activeEl?.closest(blockedSelector)
    ) {
      return null;
    }
    if (shellEl?.querySelector(".interview-overlay, [data-interview-expanded]")) {
      return null;
    }
    const composer = activeComposer();
    if (!composer || !composer.isConnected || composer.closest("[hidden]")) {
      return null;
    }
    if (
      (composer instanceof HTMLTextAreaElement ||
        composer instanceof HTMLInputElement) &&
      composer.disabled
    ) {
      return null;
    }
    if (composer.offsetParent === null) return null;
    const rect = composer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return composer;
  }
  function shouldTypeAnywhereToComposer(e: KeyboardEvent): HTMLElement | null {
    if (e.defaultPrevented || isImeEvent(e) || e.isComposing) return null;
    if (e.metaKey || e.ctrlKey || e.altKey) return null;
    if (e.key.length !== 1 || e.key === " ") return null;
    return availableComposerForAutoFocus(e.target);
  }
  function onStrayPaste(e: ClipboardEvent) {
    if (e.defaultPrevented || blockingAllInput()) return;
    const composer = availableComposerForAutoFocus(e.target);
    if (!composer) return;
    if (e.target instanceof Node && composer.contains(e.target)) return;
    const clipboardData = e.clipboardData;
    if (!clipboardData) return;
    const hasFiles = clipboardData.files && clipboardData.files.length > 0;
    const text = clipboardData.getData("text/plain") || "";
    if (!hasFiles && !text) return;
    e.preventDefault();
    composer.focus();
    if (composer.isContentEditable) {
      const sel = getSelection();
      if (
        !sel ||
        sel.rangeCount === 0 ||
        !composer.contains(sel.getRangeAt(0).startContainer)
      ) {
        const r = document.createRange();
        r.selectNodeContents(composer);
        r.collapse(false);
        sel?.removeAllRanges();
        sel?.addRange(r);
      }
    }
    let forwardedWithData = false;
    if (typeof ClipboardEvent === "function") {
      try {
        const forwarded = new ClipboardEvent("paste", {
          bubbles: true,
          cancelable: true,
          clipboardData,
        });
        const carriesFiles =
          hasFiles && (forwarded.clipboardData?.files.length ?? 0) > 0;
        const carriesText =
          !!text && forwarded.clipboardData?.getData("text/plain") === text;
        if (carriesFiles || carriesText) {
          composer.dispatchEvent(forwarded);
          forwardedWithData = true;
        }
      } catch {
        // Fall through to plain-text insertion fallback.
      }
    }
    if (!forwardedWithData && text) {
      insertCharIntoComposer(composer, text);
    }
  }
  function insertCharIntoComposer(composer: HTMLElement, ch: string) {
    composer.focus();
    if (
      composer instanceof HTMLTextAreaElement ||
      composer instanceof HTMLInputElement
    ) {
      const start = composer.selectionStart ?? composer.value.length;
      const end = composer.selectionEnd ?? start;
      composer.value =
        composer.value.slice(0, start) + ch + composer.value.slice(end);
      const nextPos = start + ch.length;
      composer.setSelectionRange(nextPos, nextPos);
      composer.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    if (composer.isContentEditable) {
      const sel = getSelection();
      if (
        !sel ||
        sel.rangeCount === 0 ||
        !composer.contains(sel.getRangeAt(0).startContainer)
      ) {
        const r = document.createRange();
        r.selectNodeContents(composer);
        r.collapse(false);
        sel?.removeAllRanges();
        sel?.addRange(r);
      }
      const inserted =
        typeof document.execCommand === "function" &&
        document.execCommand("insertText", false, ch);
      if (!inserted && sel && sel.rangeCount > 0) {
        const r = sel.getRangeAt(0);
        r.deleteContents();
        const textNode = document.createTextNode(ch);
        r.insertNode(textNode);
        r.setStartAfter(textNode);
        r.collapse(true);
        sel.removeAllRanges();
        sel.addRange(r);
        composer.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertText",
            data: ch,
          }),
        );
      }
    }
  }
  const isWindowActive = () =>
    typeof document === "undefined"
      ? true
      : document.visibilityState === "visible" && document.hasFocus();
  const [windowActive, setWindowActive] = createSignal(isWindowActive());
  const [focusRetrySeq, setFocusRetrySeq] = createSignal(0);
  const manualUnreadIds = new Set<string>();
  const autoReadFailedKeys = new Set<string>();
  const autoReadInFlight = new Set<string>();
  let prevActiveSessionId = "";
  let prevFocusRetrySeq = 0;
  let autoReadAttemptGen = 0;

  const syncWindowActive = () => setWindowActive(isWindowActive());
  const onWindowFocusOrVisible = () => {
    const active = isWindowActive();
    if (active && autoReadFailedKeys.size > 0) {
      autoReadFailedKeys.clear();
      if (windowActive()) {
        setFocusRetrySeq((n) => n + 1);
      }
    }
    setWindowActive(active);
  };

  async function setSessionUnreadState(id: string, unread: boolean) {
    if (!c.setUnread || id.startsWith("new:")) return;
    const hadManual = manualUnreadIds.has(id);
    if (unread && current()?.id === id) {
      manualUnreadIds.add(id);
      autoReadFailedKeys.delete(id);
    } else if (!unread) {
      manualUnreadIds.delete(id);
    }
    if (!unread) autoReadInFlight.add(id);
    try {
      await c.setUnread(id, unread);
      autoReadFailedKeys.delete(id);
    } catch (err) {
      if (hadManual) manualUnreadIds.add(id);
      else manualUnreadIds.delete(id);
      if (!unread && !hadManual && current()?.id === id) {
        autoReadFailedKeys.add(id);
      }
      note("Could not update unread state. " + formatError(err));
    } finally {
      if (!unread) autoReadInFlight.delete(id);
    }
  }

  async function clearAllUnreads() {
    if (!c.setUnread) return;
    const unreadSessions = c.sessions().filter((s) => s.unread && !s.isDraft);
    if (unreadSessions.length === 0) return;
    const results = await Promise.allSettled(
      unreadSessions.map(async (s) => {
        autoReadInFlight.add(s.id);
        try {
          await c.setUnread!(s.id, false);
          manualUnreadIds.delete(s.id);
          autoReadFailedKeys.delete(s.id);
        } catch (err) {
          if (s.id === current()?.id) {
            autoReadFailedKeys.add(s.id);
          }
          throw err;
        } finally {
          autoReadInFlight.delete(s.id);
        }
      }),
    );
    const failedCount = results.filter((r) => r.status === "rejected").length;
    if (failedCount > 0) {
      note(
        failedCount === unreadSessions.length
          ? "Could not clear unread sessions."
          : `Could not clear ${failedCount} of ${unreadSessions.length} unread sessions.`,
      );
    }
  }

  let lastClearedFocusKey = "";
  createEffect(() => {
    const retrySeq = focusRetrySeq();
    const cur = current();
    const curId = cur?.id ?? "";
    const activeWindow = windowActive();
    if (prevActiveSessionId !== curId || prevFocusRetrySeq !== retrySeq) {
      autoReadAttemptGen += 1;
      prevFocusRetrySeq = retrySeq;
    }
    if (prevActiveSessionId && prevActiveSessionId !== curId) {
      manualUnreadIds.delete(prevActiveSessionId);
      autoReadFailedKeys.delete(prevActiveSessionId);
    }
    prevActiveSessionId = curId;
    if (!curId || !activeWindow) {
      lastClearedFocusKey = "";
      return;
    }
    if (cur?.isDraft) return;
    if (
      cur?.unread &&
      !manualUnreadIds.has(curId) &&
      !autoReadFailedKeys.has(curId) &&
      !autoReadInFlight.has(curId) &&
      c.setUnread
    ) {
      lastClearedFocusKey = curId;
      const attemptGen = autoReadAttemptGen;
      autoReadInFlight.add(curId);
      void c
        .setUnread(curId, false)
        .then(() => {
          autoReadFailedKeys.delete(curId);
        })
        .catch((err) => {
          if (attemptGen !== autoReadAttemptGen || current()?.id !== curId) {
            return;
          }
          autoReadFailedKeys.add(curId);
          note("Could not clear unread state. " + formatError(err));
        })
        .finally(() => {
          autoReadInFlight.delete(curId);
          if (
            attemptGen !== autoReadAttemptGen &&
            current()?.id === curId &&
            !autoReadFailedKeys.has(curId)
          ) {
            setFocusRetrySeq((n) => n + 1);
          }
        });
    } else if (
      c.clearSessionNotifications &&
      (cur?.unreadError || lastClearedFocusKey !== curId)
    ) {
      lastClearedFocusKey = curId;
      void c.clearSessionNotifications(curId).catch(() => {});
    }
  });

  function rawSessionIdOf(x?: Session): string {
    if (!x || x.isDraft) return "";
    return x.sessionId || x.id.split(":").at(-1) || "";
  }
  async function copySessionId(x?: Session) {
    const sid = rawSessionIdOf(x);
    if (!sid) return;
    const ok = await copyTextWithNotice(sid, "Could not copy session ID.");
    if (ok) note(`Copied session ID: ${sid}`);
  }
  function isMarkdownCopyReady(x?: Session): boolean {
    if (!x || x.isDraft) return false;
    if (!c.view) return true;
    if (current()?.id !== x.id) return false;
    if (c.isSubscriptionReady) return c.isSubscriptionReady(x.id);
    return !!c.view(x.id);
  }
  async function copyConversationAsMarkdown(x?: Session) {
    if (!x) return;
    if (c.view) {
      if (current()?.id !== x.id) {
        note("Open this session first to copy it as Markdown.");
        return;
      }
      if (
        !x.isDraft &&
        (c.isSubscriptionReady
          ? !c.isSubscriptionReady(x.id)
          : !c.view(x.id))
      ) {
        note("Session transcript is not ready to copy yet.");
        return;
      }
    }
    let view = c.view?.(x.id);
    if (
      view?.has_older_history &&
      view.oldest_history_token &&
      c.loadOlderHistory
    ) {
      for (let page = 0; page < 5; page += 1) {
        view = c.view?.(x.id);
        if (!view?.has_older_history || !view.oldest_history_token) break;
        const status = await c.loadOlderHistory(x.id);
        if (status !== "loaded") break;
      }
      view = c.view?.(x.id);
    }
    const { markdown, hasOlderUnloaded } = formatConversationMarkdown(x, view);
    if (!markdown) {
      note("Nothing to copy yet.");
      return;
    }
    const ok = await copyTextWithNotice(
      markdown,
      "Could not copy conversation.",
    );
    if (ok) {
      note(
        hasOlderUnloaded
          ? "Copied conversation as Markdown (older history not loaded)"
          : "Copied conversation as Markdown",
      );
    }
  }
  async function copyLastCodeBlock(x?: Session) {
    if (!x) return;
    const view = c.view?.(x.id);
    const code = extractLastCodeBlock(x, view, shellEl);
    if (code === null) {
      note("No code block found in this conversation");
      return;
    }
    const ok = await copyTextWithNotice(code, "Could not copy code block.");
    if (ok) note("Copied last code block");
  }
  function collapseAllProjects() {
    const activeGroup = current() ? groupKeyOf(current()!) : "";
    const next = groups().filter((g) => g !== activeGroup);
    setFold(next);
    persist("fold", next);
  }
  function expandAllProjects() {
    setFold([]);
    persist("fold", []);
  }
  async function triggerHostReconnect(hostId: string) {
    if (c.reconnectHost) {
      await c.reconnectHost(hostId);
    } else {
      c.reconnectNow?.();
    }
  }
  const connectionBanner = createMemo(() => {
    const bState = c.bridgeState?.();
    if (bState === "reconnecting" || bState === "disconnected") {
      return {
        kind: "bridge" as const,
        hostId: undefined as string | undefined,
        reconnecting: bState === "reconnecting",
        text:
          bState === "reconnecting"
            ? "Connection lost · Reconnecting…"
            : "Connection lost · Disconnected",
      };
    }
    const failMsg = c.failure?.();
    if (failMsg) {
      return {
        kind: "bridge" as const,
        hostId: undefined as string | undefined,
        reconnecting: false,
        text: failMsg,
      };
    }
    const cur = current();
    const hostId = cur ? hostIdOfSession(cur) : "local";
    if (hostId !== "local") {
      const host = c.hosts?.().find((h) => h.host_id === hostId);
      const hState = host?.connection_state as string | undefined;
      if (
        hState === "reconnecting" ||
        hState === "error" ||
        hState === "disconnected"
      ) {
        const label = host?.label || hostLabelOf(hostId, cur?.host);
        return {
          kind: "host" as const,
          hostId,
          reconnecting: hState === "reconnecting",
          text:
            hState === "error"
              ? host?.last_error
                ? `Connection error · ${label} · ${host.last_error}`
                : `Connection error · ${label}`
              : `Reconnecting to ${label}…`,
        };
      }
    }
    return null;
  });

  const unreadCount = createMemo(
    () => c.sessions().filter((s) => s.unread && !s.isDraft).length,
  );

  const paletteExtraActions = createMemo<readonly PaletteExtraAction[]>(() => {
    const actions: PaletteExtraAction[] = [
      {
        id: "archiveHistory",
        title: "Archived sessions & history",
        category: "Session",
        keywords: "stopped resume restore history",
        onSelect: () => dialog("Archive"),
      },
    ];
    const cur = current();
    if (cur) {
      actions.push(
        {
          id: "copyConversationMarkdown",
          title: "Copy conversation as Markdown",
          category: "Session",
          keywords: "copy export markdown transcript conversation md",
          onSelect: () => void copyConversationAsMarkdown(cur),
        },
        {
          id: "copyLastCodeBlock",
          title: "Copy last code block",
          category: "Session",
          keywords: "copy code snippet block fenced last",
          onSelect: () => void copyLastCodeBlock(cur),
        },
      );
    }
    const curSid = rawSessionIdOf(cur);
    if (cur && curSid) {
      actions.push({
        id: "copySessionId",
        title: "Copy session ID",
        category: "Session",
        keywords: `copy session id uuid ${curSid}`,
        onSelect: () => void copySessionId(cur),
      });
    }
    if (groups().length > 0) {
      actions.push(
        {
          id: "collapseAllProjects",
          title: "Collapse all projects",
          category: "Workspace",
          keywords: "fold collapse sidebar projects groups",
          onSelect: () => collapseAllProjects(),
        },
        {
          id: "expandAllProjects",
          title: "Expand all projects",
          category: "Workspace",
          keywords: "unfold expand sidebar projects groups",
          onSelect: () => expandAllProjects(),
        },
      );
    }
    if (unreadCount() > 0 && c.setUnread) {
      actions.push({
        id: "clearAllUnreads",
        title: "Mark all as read",
        category: "Session",
        keywords: "mark all read unread notifications clear",
        onSelect: () => void clearAllUnreads(),
      });
    }
    return actions;
  });

  let filterTriggerEl: HTMLButtonElement | undefined;

  function openFilterMenu() {
    closeCtxMenu();
    setProjMenu(null);
    setFilterMenuOpen(true);
  }

  function toggleFilterMenu() {
    if (filterMenuOpen()) {
      setFilterMenuOpen(false);
      return;
    }
    openFilterMenu();
  }

  function onFilterTriggerKeyDown(e: KeyboardEvent) {
    if (
      e.key === "ArrowDown" ||
      e.key === "ArrowUp" ||
      e.key === "Enter" ||
      e.key === " "
    ) {
      e.preventDefault();
      e.stopPropagation();
      if (!filterMenuOpen()) {
        openFilterMenu();
      }
    } else if (e.key === "Escape" && filterMenuOpen()) {
      e.preventDefault();
      e.stopPropagation();
      setFilterMenuOpen(false);
      filterTriggerEl?.focus();
    }
  }
  function toggleActivityView() {
    const next = !activityViewActive();
    setActivityViewActive(next);
    if (next && !side()) {
      toggle(true);
    }
    if (next && activityFilter() !== "all") {
      setActivityFilter("all");
    }
    setFilterMenuOpen(false);
  }
  function beginRenameSession(x: Session) {
    if (x.isDraft && x.launching) return;
    if (!side()) toggle(true);
    if (activityViewActive() && !matchesActivityView(x)) {
      setActivityViewActive(false);
    }
    if (activityFilter() !== "all" && !matchesActivityFilter(x, activityFilter())) {
      setActivityFilter("all");
    }
    if (isSessionSnoozed(x)) {
      if (snoozedCollapsed()) setSnoozedCollapsed(false);
    } else {
      const gKey = groupKeyOf(x);
      if (fold().includes(gKey)) {
        const nextFold = fold().filter((g) => g !== gKey);
        setFold(nextFold);
        persist("fold", nextFold);
      }
    }
    setRenameDraft(x.title);
    setRenamingId(x.id);
    requestAnimationFrame(() => {
      const inp = document.querySelector<HTMLInputElement>(
        "[data-rename-session]",
      );
      if (inp) {
        inp.focus();
        inp.select();
      } else if (renamingId() === x.id) {
        setRenamingId("");
      }
    });
  }
  const blur = () => {
    syncWindowActive();
    if (confirm() || confirmBatch()) clear();
    closeCtxMenu();
    setProjMenu(null);
    setFilterMenuOpen(false);
  };
  const closeMenu = (e: PointerEvent) => {
    if (
      (ctxMenu() || projMenu()) &&
      !(e.target instanceof Element && e.target.closest(".context-menu"))
    ) {
      if (
        ctxMenu()?.anchor &&
        e.target instanceof Node &&
        ctxMenu()!.anchor!.contains(e.target)
      ) {
        return;
      }
      closeCtxMenu();
      setProjMenu(null);
    }
  };
  function renderSessionRenameInput(x: Session) {
    return (
      <input
        class="rename-input fill"
        data-rename-session
        aria-label="Rename session"
        value={renameDraft()}
        onFocus={(e) => e.currentTarget.select()}
        onInput={(e) => setRenameDraft(e.currentTarget.value)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.defaultPrevented || isImeEvent(e)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            void commitRename(x);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setRenamingId("");
          }
        }}
        onBlur={() => {
          if (renamingId() === x.id) void commitRename(x);
        }}
      />
    );
  }
  async function commitRename(target: Session) {
    const targetId = target.id;
    const nextTitle = renameDraft().trim();
    setRenamingId("");
    if (!nextTitle || nextTitle === target.title) return;
    if (!c.rename) return;
    try {
      await c.rename(targetId, nextTitle);
    } catch (err) {
      note("Could not rename session. " + formatError(err));
    }
  }
  function openProjectMenuFromElement(
    anchorEl: HTMLElement | null,
    groupKey: string,
    first?: Session,
    coords?: { x: number; y: number },
  ) {
    closeCtxMenu();
    const [hostId, path] = groupKey.split("\0");
    const actualPath = first?.projectPath || path;
    if (!actualPath) return;
    const invokerEl =
      anchorEl && anchorEl.matches("button, [tabindex]:not([tabindex='-1'])")
        ? anchorEl
        : (anchorEl?.querySelector<HTMLButtonElement>(":scope > button.project") ??
          anchorEl);
    const anchor = (invokerEl ?? anchorEl)?.getBoundingClientRect();
    const x = coords?.x || anchor?.left || 0;
    const y = coords?.y || anchor?.bottom || 0;
    setProjMenu({
      x,
      y,
      path: actualPath,
      groupKey,
      canReveal: false,
      invoker: invokerEl,
    });
    if (hostId === "local") {
      if (c.checkLocalPath) {
        void c
          .checkLocalPath(actualPath)
          .then((ok) => {
            setProjMenu((cur) =>
              cur && cur.path === actualPath ? { ...cur, canReveal: ok } : cur,
            );
          })
          .catch(() => {});
      }
    }
  }
  function onProjectContextMenu(e: MouseEvent, groupKey: string, first?: Session) {
    e.preventDefault();
    e.stopPropagation();
    openProjectMenuFromElement(
      e.currentTarget instanceof HTMLElement ? e.currentTarget : null,
      groupKey,
      first,
      { x: e.clientX, y: e.clientY },
    );
  }
  let quitSaveBtnEl: HTMLButtonElement | undefined;
  const quitCoordinator = createQuitCoordinator({
    buffers: documentBuffers,
    flushPendingDraftWrites,
    hasPendingDraftWrites,
    hasDraftWriteFailures,
    setDirtyBufferCount: c.setDirtyBufferCount,
    ackQuitProbe: c.ackQuitProbe,
    confirmQuit: c.confirmQuit,
    blurActiveElement: () => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    },
    onNotifyError: (message) => note(message, 8000),
  });

  const updateState = () => c.updateState?.() ?? null;
  const [localUpdateStarting, setLocalUpdateStarting] = createSignal(false);
  const [committingUpdateInstall, setCommittingUpdateInstall] =
    createSignal(false);
  const [localUpdateError, setLocalUpdateError] = createSignal<string | null>(
    null,
  );
  const [localUpdateChecking, setLocalUpdateChecking] = createSignal(false);
  let lastHandledReadyRev: number | null = null;

  const updateBlockingInput = createMemo(() => {
    const st = updateState()?.status;
    return (
      committingUpdateInstall() ||
      st === "installing" ||
      (st === "ready_to_install" && localUpdateError() === null)
    );
  });
  const blockingAllInput = () =>
    quitCoordinator.confirming() || updateBlockingInput();

  createEffect(() => {
    const el = shellEl;
    if (!el) return;
    const isInert = updateBlockingInput();
    el.inert = isInert;
    if (isInert) {
      el.setAttribute("inert", "");
    } else {
      el.removeAttribute("inert");
    }
  });

  function currentReadyRevision(snap = updateState()): number | null {
    if (snap?.status !== "ready_to_install") return null;
    return typeof snap.state_revision === "number" && snap.state_revision > 0
      ? snap.state_revision
      : -1;
  }

  async function finalizeReadyUpdateInstall(): Promise<void> {
    if (committingUpdateInstall()) return;
    const readyRev = currentReadyRevision();
    if (readyRev !== null) {
      lastHandledReadyRev = readyRev;
    }
    setCommittingUpdateInstall(true);
    setLocalUpdateError(null);

    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    flushPendingDraftWrites();
    documentBuffers.flushPendingRecoveryWrites();

    if (c.drainPersistenceForExit) {
      try {
        await c.drainPersistenceForExit({
          flushTimeoutMs: 5000,
          retryFailedWrites: true,
        });
      } catch (err) {
        const detail = formatError(err, "");
        try {
          await c.abortUpdateInstall?.(detail);
        } catch {
          // Best-effort abort; still surface the persistence failure cleanly.
        }
        const stillReadyRev = currentReadyRevision();
        lastHandledReadyRev = stillReadyRev;
        if (stillReadyRev !== null || !isPersistenceQuitError(err)) {
          setLocalUpdateError(
            detail || "Failed to save state before installing update.",
          );
        }
        setCommittingUpdateInstall(false);
        if (isPersistenceQuitError(err)) {
          quitCoordinator.openPersistenceFailure(
            detail,
            getPersistenceFailureDetails(err),
          );
        }
        return;
      }
    }

    try {
      const committed = await c.commitUpdateInstall?.();
      if (committed?.status === "error") {
        setLocalUpdateError(committed.error ?? "Update failed");
      }
    } catch (err) {
      const detail = formatError(err, "");
      const reconciled = await c.getUpdateState?.().catch(() => null);
      const authoritativeStatus = reconciled?.status ?? updateState()?.status;
      if (authoritativeStatus !== "installing") {
        if (authoritativeStatus === "ready_to_install") {
          await c
            .abortUpdateInstall?.(detail || "Update commit failed")
            .catch(() => null);
        }
        lastHandledReadyRev = currentReadyRevision();
        setLocalUpdateError(detail || "Update failed");
      }
    } finally {
      setCommittingUpdateInstall(false);
    }
  }

  createEffect(() => {
    const snap = updateState();
    const st = snap?.status;
    if (st === "downloading" || st === "installing") {
      setLocalUpdateStarting(false);
      setLocalUpdateError(null);
      setLocalUpdateChecking(false);
    } else if (st === "ready_to_install") {
      setLocalUpdateStarting(false);
      setLocalUpdateChecking(false);
      const rev = currentReadyRevision(snap);
      if (!committingUpdateInstall() && rev !== null && lastHandledReadyRev !== rev) {
        setLocalUpdateError(null);
        lastHandledReadyRev = rev;
        void finalizeReadyUpdateInstall();
      }
    } else if (st === "error") {
      setLocalUpdateStarting(false);
      setLocalUpdateChecking(false);
    } else if (st === "available" || st === "idle") {
      setLocalUpdateError(null);
      setLocalUpdateChecking(false);
    }
    if (st !== "ready_to_install") {
      lastHandledReadyRev = null;
    }
  });

  const effectiveUpdateStatus = createMemo(() => {
    const st = updateState()?.status;
    if (
      st === "installing" ||
      committingUpdateInstall() ||
      (st === "ready_to_install" && localUpdateError() === null)
    ) {
      return "installing" as const;
    }
    if (localUpdateStarting() || st === "downloading") {
      return "downloading" as const;
    }
    if (localUpdateError() !== null || st === "error") {
      return "error" as const;
    }
    if (localUpdateChecking() || st === "checking") {
      return "checking" as const;
    }
    return st ?? ("disabled" as const);
  });

  const showSidebarUpdateButton = createMemo(() => {
    const st = effectiveUpdateStatus();
    if (st === "available" || st === "downloading" || st === "installing") {
      return true;
    }
    if (st === "error") {
      return Boolean(
        localUpdateError() !== null || updateState()?.target_version,
      );
    }
    return false;
  });

  async function triggerCheckForUpdate(): Promise<void> {
    const st = effectiveUpdateStatus();
    if (st === "disabled" || st === "downloading" || st === "installing") {
      return;
    }
    if (updateState()?.status === "ready_to_install") {
      return;
    }
    setLocalUpdateError(null);
    setLocalUpdateChecking(true);
    try {
      await c.checkForUpdate?.();
    } catch (err) {
      const detail = formatError(err, "");
      setLocalUpdateError(detail || "Failed to check for updates.");
    } finally {
      setLocalUpdateChecking(false);
    }
  }

  async function startInstallUpdate(): Promise<void> {
    const st = effectiveUpdateStatus();
    if (st === "disabled" || st === "downloading" || st === "installing") {
      return;
    }
    if (updateState()?.status === "ready_to_install") {
      await finalizeReadyUpdateInstall();
      return;
    }
    // Immediate local visual feedback before any async flush or RPC resolves.
    setLocalUpdateError(null);
    setLocalUpdateStarting(true);

    flushPendingDraftWrites();
    documentBuffers.flushPendingRecoveryWrites();

    if (c.drainPersistenceForExit) {
      try {
        await c.drainPersistenceForExit({
          flushTimeoutMs: 5000,
          retryFailedWrites: true,
        });
      } catch (err) {
        setLocalUpdateStarting(false);
        const detail = formatError(err, "");
        if (isPersistenceQuitError(err)) {
          quitCoordinator.openPersistenceFailure(
            detail,
            getPersistenceFailureDetails(err),
          );
          return;
        }
        setLocalUpdateError(detail || "Failed to save state before updating.");
        return;
      }
    }

    try {
      const snap = await c.installUpdate?.();
      setLocalUpdateStarting(false);
      if (snap?.status === "error") {
        setLocalUpdateError(snap.error ?? "Update failed");
      }
    } catch (err) {
      setLocalUpdateStarting(false);
      const detail = formatError(err, "");
      setLocalUpdateError(detail || "Update failed");
    }
  }
  createEffect(() => {
    const count = getAllDirtyBuffers().length;
    quitCoordinator.syncDirtyCount(count);
  });
  let lastScrolledActiveId = "";
  let lastAutoFocusedSessionId = "";
  createEffect(() => {
    const id = current()?.id ?? "";
    if (!id || id === lastAutoFocusedSessionId) return;
    lastAutoFocusedSessionId = id;
    queueMicrotask(() => {
      const tryFocus = () => {
        if (current()?.id !== id) return false;
        const target = availableComposerForAutoFocus(null);
        if (!target) return false;
        focusActiveComposer();
        return true;
      };
      if (!tryFocus()) {
        requestAnimationFrame(() => {
          tryFocus();
        });
      }
    });
  });
  createEffect(() => {
    const activeId = current()?.id;
    if (!activeId || !side()) {
      if (!side()) lastScrolledActiveId = "";
      return;
    }
    if (activeId === lastScrolledActiveId) return;
    lastScrolledActiveId = activeId;
    const raf = window.requestAnimationFrame(() => {
      const el = document.querySelector<HTMLElement>(
        `aside.sidebar .session.row[data-session-id="${CSS.escape(activeId)}"]`,
      );
      el?.scrollIntoView({ block: "nearest" });
    });
    onCleanup(() => window.cancelAnimationFrame(raf));
  });

  onMount(() => {
    const openPickerEvent = () => dialog("Open project");
    const onUiCommand = (ev: Event) => {
      const detail = (ev as CustomEvent<{ cmd?: string }>).detail;
      if (detail?.cmd === "theme") {
        const arg = String(
          (detail as { cmd?: string; arg?: string }).arg || "",
        )
          .trim()
          .toLowerCase();
        if (arg === "dark" || arg === "light" || arg === "auto") {
          applyVariantPref(arg);
          return;
        }
        if (arg) {
          const hit = themes().find(
            (t) =>
              t.id.toLowerCase() === arg ||
              t.title.toLowerCase() === arg,
          );
          if (hit) {
            applyThemePref(hit.id);
            return;
          }
        }
        dialog("Appearance");
      } else if (detail?.cmd === "archive-active") {
        const cur = current();
        if (cur) void archive(cur);
      }
    };
    c.onDraftPromoted?.((draftId, realId) => {
      const draftWb = local<SessionWorkbenchState | null>(
        "workbench:" + draftId,
        null,
      );
      if (draftWb) {
        const existingRealWb = local<SessionWorkbenchState | null>(
          "workbench:" + realId,
          null,
        );
        if (!existingRealWb) {
          persist("workbench:" + realId, draftWb);
          void c.putStore?.("workbench_tabs", realId, draftWb).catch(() => {});
        }
        try {
          localStorage.removeItem("pt:workbench:" + draftId);
        } catch {
          // Storage may be unavailable.
        }
        void c.putStore?.("workbench_tabs", draftId, null).catch(() => {});
      }
      const rewritten: string[] = [];
      const origNavIdx = navIndex();
      let newNavIdx = origNavIdx;
      navStack().forEach((entry, i) => {
        const mapped = entry === draftId ? realId : entry;
        if (rewritten.length > 0 && rewritten[rewritten.length - 1] === mapped) {
          if (i <= origNavIdx) newNavIdx = Math.max(0, newNavIdx - 1);
          return;
        }
        rewritten.push(mapped);
      });
      setNavStack(rewritten);
      setNavIndex(
        rewritten.length ? Math.min(newNavIdx, rewritten.length - 1) : -1,
      );
      setSelected((prev) =>
        prev.map((sid) => (sid === draftId ? realId : sid)),
      );
      if (anchor() === draftId) setAnchor(realId);
      // Only switch active session if operator is STILL viewing draftId!
      if (id() === draftId) {
        choose(realId);
        persist("last", realId);
      }
    });
    c.onNotificationFocus?.((targetId) => {
      const target = c.sessions().find((s) => s.id === targetId);
      if (!target) return;
      const gKey = groupKeyOf(target);
      if (fold().includes(gKey)) {
        const nextFold = fold().filter((x) => x !== gKey);
        setFold(nextFold);
        persist("fold", nextFold);
      }
      go(targetId);
    });
    c.onMenuAction?.((action, eventProbeGen) => {
      if (action === "requestQuit") {
        void quitCoordinator.requestQuit(eventProbeGen);
        return;
      }
      if (action === "checkForUpdates") {
        dialog("Updates");
        if (updateState()?.status !== "disabled") {
          void triggerCheckForUpdate();
        }
        return;
      }
      const isZoomAction =
        action === "zoomIn" || action === "zoomOut" || action === "zoomReset";
      if (isRecordingShortcut()) return;
      if (
        (hasOpenModal() || Boolean(document.querySelector(".overlay"))) &&
        !(isZoomAction && isSettingsModalOpen())
      ) {
        return;
      }
      executeCommand(action, commandContext());
    });
    c.onArchiveSettled?.((event) => {
      clearArchivePending([event.id]);
      if (event.status === "stopped") {
        asyncArchiveFailures.delete(event.id);
        unsnoozeSession(event.id);
        clearSessionFileBuffers(event.id);
        if (toastOwnerId === event.id || undo() === event.id) {
          const title =
            c.archived().find((a) => a.id === event.id)?.title || "session";
          note("Archived “" + title + "”");
          toastOwnerId = event.id;
          allow(event.id);
        }
        return;
      }
      if (event.status === "restored") {
        asyncArchiveFailures.delete(event.id);
        if (toastOwnerId === event.id || undo() === event.id) clear();
        return;
      }
      asyncArchiveFailures.set(event.id, event.detail);
      const title =
        c.sessions().find((s) => s.id === event.id)?.title || "session";
      note("Could not stop “" + title + "”. " + event.detail, 10000);
    });
    const disposeCommands = registerCommandHandlers({
      search: () => {
        setPaletteInitialQuery("");
        dialog("Search sessions");
      },
      projectPicker: () => {
        dialog("Open project");
      },
      shortcuts: () => {
        dialog("Shortcuts");
      },
      openAppearance: () => {
        dialog("Appearance");
      },
      checkForUpdates: () => {
        dialog("Updates");
        if (updateState()?.status !== "disabled") {
          void triggerCheckForUpdate();
        }
      },
      zoomIn: () => {
        applyFontSizePx(fontSizePx() + 1);
      },
      zoomOut: () => {
        applyFontSizePx(fontSizePx() - 1);
      },
      zoomReset: () => {
        applyFontSizePx(DEFAULT_FONT_SIZE_PX);
      },
      restoreArchived: () => {
        if (current() && api?.reopenClosedTab()) return;
        const newest = c.archived()[0];
        if (!newest) {
          note("No recently archived sessions");
          return;
        }
        void restore(newest.id);
      },
      newSession: () => {
        const dest = destinationFromSession(current());
        if (!dest) {
          dialog("Open project");
          return;
        }
        startConversationInProject(dest);
      },
      newTab: () => {
        api?.action("newTab");
      },
      find: () => {
        return dispatchPaneFind();
      },
      closeTab: () => {
        const cur = current();
        if (!cur) {
          void c.hideWindow?.().catch(() => {});
          return;
        }
        if (api?.closeActiveTab()) return;
        if (cur.isDraft) {
          void c.hideWindow?.().catch(() => {});
          return;
        }
        const dest = destinationFromSession(cur);
        if (!dest) {
          void c.hideWindow?.().catch(() => {});
          return;
        }
        startConversationInProject(dest);
      },
      toggleSidebar: () => {
        toggle(!side());
      },
      toggleActivityView: () => {
        toggleActivityView();
      },
      toggleUnread: () => {
        const x = current();
        if (!x || x.isDraft || !c.setUnread) return;
        void setSessionUnreadState(x.id, !x.unread);
      },
      togglePin: () => {
        const x = current();
        if (!x || x.isDraft) return;
        togglePinSession(x);
      },
      renameSession: () => {
        const x = current();
        if (!x || (x.isDraft && x.launching)) return;
        beginRenameSession(x);
      },
      archive: () => {
        const x = current();
        if (x) void archive(x);
      },
      back: () => {
        if (current()) navigate(-1);
      },
      forward: () => {
        if (current()) navigate(1);
      },
      prevSession: () => {
        const x = current();
        if (!x) return;
        const list = visibleSessions();
        if (!list.length) return;
        const idx = list.findIndex((r) => r.id === x.id);
        const target =
          idx < 0
            ? list[list.length - 1]
            : list[(idx - 1 + list.length) % list.length];
        if (target && target.id !== x.id) go(target.id, { autoResume: true });
      },
      nextSession: () => {
        const x = current();
        if (!x) return;
        const list = visibleSessions();
        if (!list.length) return;
        const idx = list.findIndex((r) => r.id === x.id);
        const target =
          idx < 0 ? list[0] : list[(idx + 1) % list.length];
        if (target && target.id !== x.id) go(target.id, { autoResume: true });
      },
      nextWaiting: () => {
        const x = current();
        if (!x) return;
        const rows = c.sessions();
        const i = rows.indexOf(x);
        const y = [...rows.slice(i + 1), ...rows.slice(0, i)].find(
          (r) => r.waiting,
        );
        if (y) go(y.id);
      },
      nextUnread: () => {
        const x = current();
        if (!x) return;
        const rows = c.sessions();
        const i = rows.indexOf(x);
        const y = [...rows.slice(i + 1), ...rows.slice(0, i)].find(
          (r) => r.unread,
        );
        if (y) go(y.id);
      },
      overview: () => {
        api?.action("overview");
      },
      zoom: () => {
        api?.action("zoom");
      },
      nextPane: () => {
        api?.action("nextPane");
      },
      prevPane: () => {
        api?.action("prevPane");
      },
      toggleDrawer: () => {
        api?.action("toggleDrawer");
      },
      openFiles: () => {
        api?.action("openFiles");
      },
      openReview: () => {
        api?.action("openReview");
      },
      mcpMenu: () => {
        api?.action("mcpMenu");
      },
      toggleTerminal: () => {
        api?.action("toggleTerminal");
      },
      composer: () => {
        api?.action("composer");
      },
    });
    const onWindowResize = () => {
      setViewportWidth(window.innerWidth);
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      flushPendingDraftWrites();
      documentBuffers.flushPendingRecoveryWrites();
      if (!quitCoordinator.shouldPreventUnload()) return;
      e.preventDefault();
      e.returnValue = "";
    };
    const onGlobalContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target;
      const inEditable =
        target instanceof Element &&
        Boolean(
          target.closest(
            'textarea, [contenteditable]:not([contenteditable="false"]), .cm-content, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"])',
          ),
        );
      const sel = window.getSelection();
      const hasSelection = Boolean(
        sel && !sel.isCollapsed && sel.toString().length > 0,
      );
      if (!inEditable && !hasSelection) {
        e.preventDefault();
      }
    };
    const onMouseNavDown = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return;
      if (hasOpenModal() || isRecordingShortcut()) return;
      dispatchMouseNav(e, commandContext());
    };
    const onMouseNavAux = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
      }
    };
    const onConfirmingQuitBlockEvent = (e: Event) => {
      if (!blockingAllInput()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    const confirmingQuitBlockedEvents = [
      "keydown",
      "keypress",
      "beforeinput",
      "input",
      "paste",
      "cut",
      "drop",
      "compositionstart",
      "compositionupdate",
    ] as const;
    for (const evName of confirmingQuitBlockedEvents) {
      window.addEventListener(evName, onConfirmingQuitBlockEvent, true);
    }
    window.addEventListener("keydown", key);
    window.addEventListener("paste", onStrayPaste);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", onWindowResize);
    window.addEventListener("focus", onWindowFocusOrVisible);
    document.addEventListener("visibilitychange", onWindowFocusOrVisible);
    installPaneFindBridge();
    window.addEventListener("pointerdown", closeMenu);
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("contextmenu", onGlobalContextMenu);
    window.addEventListener("mousedown", onMouseNavDown);
    window.addEventListener("auxclick", onMouseNavAux);
    const onToastEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<{ message?: string; ms?: number }>)
        .detail;
      if (detail?.message) note(detail.message, detail.ms);
    };
    window.addEventListener("pt-open-project-picker", openPickerEvent);
    window.addEventListener("pt-ui-command", onUiCommand);
    window.addEventListener("pt-toast", onToastEvent);
    onCleanup(() => {
      quitCoordinator.dispose();
      disposeCommands();
      for (const evName of confirmingQuitBlockedEvents) {
        window.removeEventListener(evName, onConfirmingQuitBlockEvent, true);
      }
      window.removeEventListener("resize", onWindowResize);
      window.removeEventListener("focus", onWindowFocusOrVisible);
      document.removeEventListener("visibilitychange", onWindowFocusOrVisible);
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("contextmenu", onGlobalContextMenu);
      window.removeEventListener("mousedown", onMouseNavDown);
      window.removeEventListener("auxclick", onMouseNavAux);
      window.removeEventListener("pt-open-project-picker", openPickerEvent);
      window.removeEventListener("pt-ui-command", onUiCommand);
      window.removeEventListener("pt-toast", onToastEvent);
    });
  });
  onCleanup(() => {
    clear();
    dismissHoverPreview();
    stopLeftResizeDrag?.();
    window.removeEventListener("keydown", key);
    window.removeEventListener("paste", onStrayPaste);
    window.removeEventListener("blur", blur);
    window.removeEventListener("pointerdown", closeMenu);
  });
  const visibleStoreRecoveryWarnings = createMemo(() => {
    const dismissed = dismissedRecoveryWarnings();
    return (c.storeRecoveryWarnings?.() ?? []).filter(
      (w) => !dismissed.has(w.quarantine_path),
    );
  });
  function dismissStoreRecoveryWarning(quarantinePath: string) {
    setDismissedRecoveryWarnings((prev) => {
      const next = new Set(prev);
      next.add(quarantinePath);
      return next;
    });
  }
  function renderStoreRecoveryBanner() {
    return (
      <Show when={visibleStoreRecoveryWarnings().length > 0}>
        <div
          class="store-recovery-banner-stack"
          data-store-recovery-banner
          role="alert"
        >
          <For each={visibleStoreRecoveryWarnings()}>
            {(warning) => (
              <div
                class="store-recovery-banner"
                data-store-recovery-item
                data-store-recovery-partition={warning.affected_data}
              >
                <CircleAlert
                  class="store-recovery-banner-icon"
                  aria-hidden="true"
                />
                <div class="store-recovery-banner-body">
                  <div class="store-recovery-banner-title">
                    Recovered corrupted{" "}
                    <code class="store-recovery-banner-partition">
                      {warning.affected_data}
                    </code>
                  </div>
                  <div class="store-recovery-banner-message">
                    {warning.message}
                  </div>
                  <div class="store-recovery-banner-path">
                    Quarantined file:{" "}
                    <code data-store-recovery-path>
                      {warning.quarantine_path}
                    </code>
                  </div>
                </div>
                <button
                  type="button"
                  class="store-recovery-banner-dismiss"
                  data-store-recovery-dismiss
                  aria-label={`Dismiss ${warning.affected_data} recovery warning`}
                  onClick={() =>
                    dismissStoreRecoveryWarning(warning.quarantine_path)
                  }
                >
                  <X aria-hidden="true" />
                  <span>Dismiss</span>
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>
    );
  }
  function renderTopBanners() {
    return (
      <>
        {renderStoreRecoveryBanner()}
        {renderConnectionBanner()}
      </>
    );
  }
  function renderConnectionBanner() {
    return (
      <Show when={connectionBanner()}>
        {(banner) => (
          <div
            class="connection-banner"
            data-connection-banner
            data-connection-kind={banner().kind}
            role="status"
            aria-live="polite"
          >
            <Show
              when={banner().reconnecting || reconnectingBanner()}
              fallback={
                <WifiOff class="connection-banner-icon" aria-hidden="true" />
              }
            >
              <LoaderCircle
                class="spin connection-banner-icon"
                aria-hidden="true"
              />
            </Show>
            <span class="connection-banner-text">{banner().text}</span>
            <button
              type="button"
              class="connection-banner-btn"
              data-connection-reconnect
              disabled={reconnectingBanner()}
              onClick={() => {
                const b = banner();
                if (b.kind === "host" && b.hostId) {
                  setReconnectingBanner(true);
                  void triggerHostReconnect(b.hostId)
                    .catch((err) => note(formatError(err)))
                    .finally(() => setReconnectingBanner(false));
                } else {
                  c.reconnectNow?.();
                }
              }}
            >
              {reconnectingBanner() ? "Reconnecting…" : "Reconnect"}
            </button>
          </div>
        )}
      </Show>
    );
  }

  return (
    <>
    <div
      ref={shellEl}
      class="shell"
      classList={{ "left-resizing": draggingLeftResize() }}
      data-theme={theme()}
      data-variant={resolvedVariant()}
      data-macos-overlay={macOverlay ? "true" : undefined}
      data-sidebar-open={side() ? "true" : "false"}
      data-confirming-quit={quitCoordinator.confirming() ? "true" : undefined}
      style={shellStyle() as JSX.CSSProperties}
    >
      <div class="topbar-left" data-tauri-drag-region>
        <div class="chrome">
          <button
            data-sidebar-toggle
            title={shortcutTitle(
              side() ? "Hide sidebar" : "Show sidebar",
              "toggleSidebar",
            )}
            aria-label={side() ? "Hide sidebar" : "Show sidebar"}
            aria-expanded={side()}
            onClick={() => toggle(!side())}
          >
            <PanelLeft />
          </button>
          <button
            data-nav-back
            title={shortcutTitle("Back", "back")}
            aria-label="Back"
            disabled={!canBack()}
            onClick={() => navigate(-1)}
          >
            <ArrowLeft />
          </button>
          <button
            data-nav-forward
            title={shortcutTitle("Forward", "forward")}
            aria-label="Forward"
            disabled={!canForward()}
            onClick={() => navigate(1)}
          >
            <ArrowRight />
          </button>
          <Show when={!side()}>
            <button
              data-topbar-new-session
              title={shortcutTitle("New session", "newSession")}
              aria-label="New session"
              onClick={() => act("newSession")}
            >
              <SquarePen />
            </button>
            <button
              data-quick-nav
              title={shortcutTitle("Quick navigate", "search")}
              aria-label="Quick navigate"
              onClick={() => act("search")}
            >
              <Search />
            </button>
          </Show>
        </div>
      </div>
      <Show when={side()}>
        <div
          class="sidebar-scrim"
          data-sidebar-scrim
          aria-hidden="true"
          onClick={() => toggle(false)}
        />
        <aside
          ref={(el) => {
            sidebarEl = el;
            setSidebarNode(el);
          }}
          class="sidebar"
        >
          <div class="sidebar-drag" data-tauri-drag-region />
          <button onClick={() => act("newSession")}>
            <SquarePen />
            <span class="truncate">New session</span>
          </button>
          <button onClick={() => act("search")}>
            <Search />
            <span class="fill truncate">Search sessions</span>
            <kbd>{pretty(binding("search"))}</kbd>
          </button>
          <div class="sidebar-head row">
            <span class="sidebar-head-label fill truncate">
              {activityViewActive() ? "Activity" : "Sessions"}
            </span>
            <div class="sidebar-head-actions row">
              <button
                type="button"
                class="sidebar-icon-btn"
                aria-label="Add project"
                title="Add project"
                onClick={() => dialog("Open project")}
              >
                <FolderPlus />
              </button>
              <Show when={unreadCount() >= 2 || activityViewActive()}>
                <button
                  type="button"
                  class="sidebar-icon-btn"
                  classList={{
                    active: activityViewActive(),
                    attention: !activityViewActive() && unreadCount() >= 2,
                  }}
                  data-activity-view-toggle
                  aria-label={
                    activityViewActive()
                      ? "Turn off activity view"
                      : "View activity"
                  }
                  title={
                    activityViewActive()
                      ? "Turn off activity view"
                      : "View activity"
                  }
                  aria-pressed={activityViewActive()}
                  onClick={toggleActivityView}
                >
                  <Bell />
                  <Show when={!activityViewActive() && unreadCount() > 0}>
                    <span
                      class="sidebar-icon-dot"
                      data-activity-attention-dot
                      aria-hidden="true"
                    />
                  </Show>
                </button>
              </Show>
              <button
                ref={(el) => (filterTriggerEl = el)}
                type="button"
                class="sidebar-icon-btn"
                classList={{
                  active: activityFilter() !== "all",
                  open: filterMenuOpen(),
                }}
                data-sidebar-filter-trigger
                data-filter-active={
                  activityFilter() !== "all" ? activityFilter() : undefined
                }
                aria-label="Filter sessions"
                title={
                  activityFilter() !== "all"
                    ? `Filter: ${ACTIVITY_FILTERS.find((f) => f.id === activityFilter())?.label ?? activityFilter()}`
                    : "Filter sessions"
                }
                aria-haspopup="menu"
                aria-expanded={filterMenuOpen()}
                onClick={toggleFilterMenu}
                onKeyDown={onFilterTriggerKeyDown}
              >
                <ListFilter />
                <Show when={activityFilter() !== "all"}>
                  <span
                    class="sidebar-icon-dot"
                    data-sidebar-filter-dot
                    aria-hidden="true"
                  />
                </Show>
              </button>
              <Show when={filterMenuOpen()}>
                {(() => {
                  const filterItems = (): ContextMenuItem[] => {
                    const allSessions = c.sessions();
                    const list: ContextMenuItem[] = ACTIVITY_FILTERS.map((f) => {
                      const count =
                        f.id === "all"
                          ? allSessions.length
                          : allSessions.filter((s) =>
                              matchesActivityFilter(s, f.id),
                            ).length;
                      const selected =
                        !activityViewActive() && activityFilter() === f.id;
                      return {
                        id: `filter:${f.id}`,
                        role: "menuitemradio",
                        checked: selected,
                        label: f.label,
                        itemClass: "sidebar-filter-item",
                        icon: () => (selected ? <Check /> : undefined),
                        trailing: () => (
                          <small
                            class="sidebar-filter-count"
                            data-filter-count={f.id}
                          >
                            {count}
                          </small>
                        ),
                        attrs: { "data-filter-option": f.id },
                        onSelect: () => {
                          setActivityViewActive(false);
                          setActivityFilter(f.id);
                        },
                      };
                    });
                    if (activityFilter() !== "all" || activityViewActive()) {
                      list.push(
                        { kind: "separator" },
                        {
                          id: "filter-clear",
                          label: "Clear filter",
                          itemClass: "sidebar-filter-action",
                          attrs: { "data-filter-clear": "" },
                          onSelect: () => {
                            setActivityViewActive(false);
                            setActivityFilter("all");
                          },
                        },
                      );
                    }
                    if (unreadCount() > 0 && c.setUnread) {
                      list.push(
                        { kind: "separator" },
                        {
                          id: "filter-clear-all-unreads",
                          label: "Mark all as read",
                          itemClass: "sidebar-filter-action",
                          attrs: { "data-clear-all-unreads": "" },
                          onSelect: () => void clearAllUnreads(),
                        },
                      );
                    }
                    const archivedCount = c.archived().length;
                    list.push(
                      { kind: "separator" },
                      {
                        id: "filter-archived",
                        label: "Archived sessions…",
                        itemClass: "sidebar-filter-item sidebar-filter-action",
                        icon: () => <Archive />,
                        trailing:
                          archivedCount > 0
                            ? () => (
                                <small
                                  class="sidebar-filter-count"
                                  data-filter-count="archived"
                                >
                                  {archivedCount}
                                </small>
                              )
                            : undefined,
                        attrs: { "data-filter-archived": "" },
                        onSelect: () => dialog("Archive"),
                      },
                    );
                    return list;
                  };
                  return (
                    <ContextMenu
                      anchor={filterTriggerEl}
                      placement="bottom-end"
                      gap={4}
                      invoker={filterTriggerEl}
                      mount={shellEl}
                      class="sidebar-filter-menu"
                      attrs={{ "data-sidebar-filter-menu": "" }}
                      ariaLabel="Filter sessions by activity"
                      items={filterItems()}
                      onClose={() => setFilterMenuOpen(false)}
                    />
                  );
                })()}
              </Show>
            </div>
          </div>
          <Show when={isFilterActive()}>
            <div class="sidebar-active-filter" data-sidebar-active-filter>
              <span class="sidebar-active-filter-chip">
                <span class="truncate">
                  {activityViewActive()
                    ? "Activity"
                    : ACTIVITY_FILTERS.find((f) => f.id === activityFilter())
                        ?.label}
                </span>
                <button
                  type="button"
                  class="sidebar-active-filter-dismiss"
                  data-sidebar-active-filter-dismiss
                  aria-label="Clear filter"
                  title="Clear filter"
                  onClick={() => {
                    setActivityViewActive(false);
                    setActivityFilter("all");
                  }}
                >
                  <X />
                </button>
              </span>
            </div>
          </Show>
          <div class="fill scroll" onScroll={() => dismissHoverPreview()}>
            <Show
              when={c.sessions().length === 0 && !groups().length && !isFilterActive()}
            >
              <p class="sidebar-empty muted" data-sidebar-empty>
                No sessions yet
              </p>
            </Show>
            <Show
              when={
                isFilterActive() &&
                filteredGroups().length === 0 &&
                snoozedSessions().length === 0
              }
            >
              <div class="sidebar-filter-empty" data-sidebar-filter-empty>
                <span>
                  {activityViewActive()
                    ? "No active sessions"
                    : `No ${activityFilter()} sessions`}
                </span>
                <button
                  type="button"
                  data-sidebar-filter-reset
                  onClick={() => {
                    setActivityViewActive(false);
                    setActivityFilter("all");
                  }}
                >
                  Show all
                </button>
              </div>
            </Show>
            <For each={filteredGroups()}>
              {(g, groupIdx) => {
                const closed = () => !isFilterActive() && fold().includes(g);
                const groupSessions = () => orderedGroupSessions(g);
                const firstSession = () => groupSessions()[0];
                const projPinId = () => projectPinIdOf(g);
                const pinned = () => isProjectPinned(g);
                const showProjectPinDivider = () => {
                  if (!pinned()) return false;
                  const nextGroup = filteredGroups()[groupIdx() + 1];
                  return !!nextGroup && !isProjectPinned(nextGroup);
                };
                const projName = () => firstSession()?.project || projectName(g);
                const projectPath = () => firstSession()?.projectPath || g.split("\0")[1];
                const hostId = () => g.split("\0")[0];
                const hostBadge = () =>
                  hostLabelOf(hostId(), firstSession()?.host || host()?.label);
                const remote = () => hostId() !== "local";
                const host = () => c.hosts?.().find(h => h.host_id === hostId());
                const state = () => host()?.connection_state ?? "disconnected";
                const failed = () => state() === "error" || state() === "disconnected";
                const offline = () => remote() && state() !== "connected";
                const detail = () => `SSH · ${hostBadge()} · ${hostState(host())}`;
                const projectLabel = () =>
                  hostId() === "local"
                    ? projName()
                    : projName() + " · " + hostBadge();
                return (
                  <>
                    <div
                      class="project-head row"
                      classList={{ pinned: pinned() }}
                      data-project-group={projPinId()}
                      data-project-host={hostId()}
                      data-project-pinned={pinned() ? "true" : undefined}
                      onContextMenu={(e) =>
                        onProjectContextMenu(e, g, firstSession())
                      }
                      onKeyDown={(e) => {
                        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                          e.preventDefault();
                          e.stopPropagation();
                          openProjectMenuFromElement(e.currentTarget, g, firstSession());
                        }
                      }}
                    >
                      <button
                        class="project fill"
                        onPointerDown={(e) => {
                          if (!pinned()) return;
                          startPinDrag(
                            e,
                            visiblePinnedProjects(),
                            projPinId(),
                            "data-project-group",
                            saveVisibleProjectPins,
                          );
                        }}
                        aria-expanded={!closed()}
                        style={{ "--folder-tint": remote() ? hostTint(hostId()) : undefined }}
                        title={`${hostId() === "local" ? "Local" : "SSH · " + hostBadge()} · ${projectPath()}`}
                        onClick={() => {
                          if (isFilterActive()) return;
                          let f = closed()
                            ? fold().filter((x) => x !== g)
                            : [...fold(), g];
                          setFold(f);
                          persist("fold", f);
                        }}
                      >
                        {closed() ? <Folder /> : <FolderOpen />}
                        <span class="fill truncate">{projName()}</span>
                        <Show when={pinned()}>
                          <Pin
                            class="project-pin-badge"
                            data-project-pin-badge
                            aria-hidden="true"
                          />
                        </Show>
                      </button>
                      <Show when={remote()}>
                        <button
                          class="project-host"
                          data-state={state()}
                          classList={{ failed: failed() }}
                          title={detail() + (failed() ? " · Reconnect" : "")}
                          aria-label={detail() + (failed() ? " · Reconnect" : "")}
                          disabled={!failed()}
                          onClick={() => void triggerHostReconnect(hostId())}
                        >
                          {failed() ? (
                            <WifiOff />
                          ) : offline() ? (
                            <LoaderCircle class="spin" />
                          ) : (
                            <Check />
                          )}
                          <span class="truncate">{hostBadge()}</span>
                        </button>
                      </Show>
                      <div class="project-actions row">
                        <button
                          aria-haspopup="menu"
                          aria-label={"Project menu for " + projectLabel()}
                          onClick={(e) => onProjectContextMenu(e, g, firstSession())}
                        >
                          <Ellipsis />
                        </button>
                        <button
                          type="button"
                          class="project-add"
                          data-project-new
                          disabled={offline()}
                          title={offline() ? detail() : "New session in " + projectLabel()}
                          aria-label={"New session in " + projectLabel()}
                          onClick={(e) => {
                            e.stopPropagation();
                            const dest = firstSession() ? destinationFromSession(firstSession()) : {
                              hostId: hostId(), hostLabel: hostBadge(),
                              projectPath: projectPath(), projectName: projName(),
                            };
                            if (dest) startConversationInProject(dest);
                            else dialog("Open project");
                          }}
                        >
                          <Plus />
                        </button>
                      </div>
                    </div>
                    <Show when={!closed()}>
                      <For each={groupSessions()}>
                        {(x, sessionIdx) => {
                          const showSessionPinDivider = () => {
                            if (!x.starred) return false;
                            const nextSess = groupSessions()[sessionIdx() + 1];
                            return !!nextSess && !nextSess.starred;
                          };
                          return (
                            <>
                              <div
                                class="session row"
                                data-session-id={x.id}
                                data-session-pinned={x.starred ? "true" : undefined}
                                classList={{
                                  chosen: current()?.id === x.id,
                                  selected: selected().includes(x.id),
                                  pinned: !!x.starred,
                                  "is-renaming": renamingId() === x.id,
                                  "is-archive-confirming": confirm()?.id === x.id,
                                }}
                                onMouseOver={(e) => {
                                  if ((e.target as Element).closest(".session-pin, .archive")) {
                                    scheduleHoverPreviewDismiss();
                                  } else if (!hoverPreviewTimer) {
                                    scheduleHoverPreview(x.id, e.currentTarget);
                                  }
                                }}
                                onMouseLeave={(e) => {
                                  const next = e.relatedTarget as Node | null;
                                  if (
                                    next &&
                                    hoverPreviewCardEl()?.contains(next)
                                  ) {
                                    cancelHoverPreviewClose();
                                    return;
                                  }
                                  scheduleHoverPreviewDismiss();
                                }}
                                onPointerDown={() => dismissHoverPreview()}
                                onContextMenu={(e) => {
                                  dismissHoverPreview();
                                  onSessionContextMenu(e, x);
                                }}
                                onKeyDown={(e) => {
                                  if (renamingId() === x.id) return;
                                  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    dismissHoverPreview();
                                    openSessionMenuFromElement(e.currentTarget, x);
                                  }
                                }}
                              >
                                <Show
                                  when={renamingId() === x.id}
                                  fallback={
                                    <button
                                      class="fill"
                                      onPointerDown={(e) => {
                                        if (!x.starred) return;
                                        startPinDrag(
                                          e,
                                          visibleGroupStarredIds(g),
                                          x.id,
                                          "data-session-id",
                                          (nextVisible) => saveVisibleGroupPins(g, nextVisible),
                                        );
                                      }}
                                      onClick={(e) => onSessionClick(e, x)}
                                      onDblClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        beginRenameSession(x);
                                      }}
                                    >
                                      {renderSessionStatus(x)}
                                      <span class="fill truncate session-title">
                                        {x.title}
                                      </span>
                                      {renderSessionDraftBadge(x)}
                                      <Show
                                        when={
                                          !x.isDraft &&
                                          !isSessionWorking(x) &&
                                          !x.waiting &&
                                          !x.error &&
                                          !x.disconnected &&
                                          !offline() &&
                                          x.lastActiveAtMs
                                        }
                                      >
                                        {(ts) => (
                                          <span
                                            class="session-time"
                                            data-session-time
                                            title={`Last active ${formatExactTime(ts())}`}
                                          >
                                            {formatRelativeTime(
                                              ts(),
                                              relativeTimeNow(),
                                            )}
                                          </span>
                                        )}
                                      </Show>
                                    </button>
                                  }
                                >
                                  {renderSessionRenameInput(x)}
                                </Show>
                                <Show
                                  when={
                                    renamingId() !== x.id &&
                                    !x.isDraft &&
                                    c.toggleStar
                                  }
                                >
                                  <button
                                    type="button"
                                    class="session-pin"
                                    classList={{ pinned: !!x.starred }}
                                    data-session-pin={x.id}
                                    aria-pressed={!!x.starred}
                                    title={
                                      x.starred
                                        ? "Unpin " + x.title
                                        : "Pin " + x.title
                                    }
                                    aria-label={
                                      x.starred
                                        ? "Unpin " + x.title
                                        : "Pin " + x.title
                                    }
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      togglePinSession(x);
                                    }}
                                  >
                                    <Pin />
                                  </button>
                                </Show>
                                <Show when={renamingId() !== x.id}>
                                  <button
                                    class="archive"
                                    classList={{
                                      "is-confirming": confirm()?.id === x.id,
                                    }}
                                    data-archive-confirming={
                                      confirm()?.id === x.id
                                        ? "true"
                                        : undefined
                                    }
                                    aria-describedby={
                                      confirm()?.id === x.id && confirmAnchor()
                                        ? "archive-confirm-popover"
                                        : undefined
                                    }
                                    disabled={!!pending()}
                                    title={
                                      confirm()?.id === x.id
                                        ? "Confirm archive " + x.title
                                        : "Archive " + x.title
                                    }
                                    aria-label={
                                      confirm()?.id === x.id
                                        ? "Confirm archive " + x.title
                                        : "Archive " + x.title
                                    }
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void archive(x, e.currentTarget);
                                    }}
                                  >
                                    <Archive />
                                  </button>
                                </Show>
                              </div>
                              <Show when={showSessionPinDivider()}>
                                <div
                                  class="sidebar-pin-divider session-pin-divider"
                                  data-session-pin-divider
                                  role="separator"
                                />
                              </Show>
                            </>
                          );
                        }}
                      </For>
                    </Show>
                    <Show when={showProjectPinDivider()}>
                      <div
                        class="sidebar-pin-divider"
                        data-project-pin-divider
                        role="separator"
                      />
                    </Show>
                  </>
                );
              }}
            </For>
            <Show when={snoozedSessions().length > 0}>
              <div class="sidebar-snoozed-section" data-snoozed-section>
                <button
                  type="button"
                  class="sidebar-snoozed-head"
                  data-snoozed-toggle
                  aria-expanded={!snoozedCollapsed()}
                  onClick={() => setSnoozedCollapsed((v) => !v)}
                >
                  {snoozedCollapsed() ? <ChevronRight /> : <ChevronDown />}
                  <BellOff class="sidebar-snoozed-icon" aria-hidden="true" />
                  <span class="fill truncate">Snoozed</span>
                  <span class="sidebar-snoozed-count" data-snoozed-count>
                    {snoozedSessions().length}
                  </span>
                </button>
                <Show when={!snoozedCollapsed()}>
                  <For each={snoozedSessions()}>
                    {(x) => {
                      const entry = () => snoozedMap()[x.id];
                      return (
                        <div
                          class="session row is-snoozed"
                          data-session-id={x.id}
                          data-session-snoozed="true"
                          classList={{
                            chosen: current()?.id === x.id,
                            selected: selected().includes(x.id),
                            "is-renaming": renamingId() === x.id,
                            "is-archive-confirming": confirm()?.id === x.id,
                          }}
                          onMouseOver={(e) => {
                            if ((e.target as Element).closest(".session-unsnooze, .archive")) {
                              scheduleHoverPreviewDismiss();
                            } else if (!hoverPreviewTimer) {
                              scheduleHoverPreview(x.id, e.currentTarget);
                            }
                          }}
                          onMouseLeave={(e) => {
                            const next = e.relatedTarget as Node | null;
                            if (next && hoverPreviewCardEl()?.contains(next)) {
                              cancelHoverPreviewClose();
                              return;
                            }
                            scheduleHoverPreviewDismiss();
                          }}
                          onPointerDown={() => dismissHoverPreview()}
                          onContextMenu={(e) => {
                            dismissHoverPreview();
                            onSessionContextMenu(e, x);
                          }}
                          onKeyDown={(e) => {
                            if (renamingId() === x.id) return;
                            if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                              e.preventDefault();
                              e.stopPropagation();
                              dismissHoverPreview();
                              openSessionMenuFromElement(e.currentTarget, x);
                            }
                          }}
                        >
                          <Show
                            when={renamingId() === x.id}
                            fallback={
                              <button
                                class="fill"
                                onClick={(e) => onSessionClick(e, x)}
                                onDblClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  beginRenameSession(x);
                                }}
                              >
                                {renderSessionStatus(x, true)}
                                <span class="fill truncate session-title">
                                  {x.title}
                                </span>
                                {renderSessionDraftBadge(x)}
                                <Show when={entry()}>
                                  {(en) => (
                                    <span
                                      class="snooze-badge"
                                      data-snooze-badge
                                    >
                                      {formatSnoozeBadge(en(), relativeTimeNow())}
                                    </span>
                                  )}
                                </Show>
                              </button>
                            }
                          >
                            {renderSessionRenameInput(x)}
                          </Show>
                          <Show when={renamingId() !== x.id}>
                            <button
                              type="button"
                              class="session-unsnooze"
                              data-session-unsnooze={x.id}
                              title={`Unsnooze ${x.title}`}
                              aria-label={`Unsnooze ${x.title}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                unsnoozeSession(x.id);
                              }}
                            >
                              <Bell />
                            </button>
                            <button
                              class="archive"
                              classList={{
                                "is-confirming": confirm()?.id === x.id,
                              }}
                              data-archive-confirming={
                                confirm()?.id === x.id ? "true" : undefined
                              }
                              aria-describedby={
                                confirm()?.id === x.id && confirmAnchor()
                                  ? "archive-confirm-popover"
                                  : undefined
                              }
                              disabled={!!pending()}
                              title={
                                confirm()?.id === x.id
                                  ? "Confirm archive " + x.title
                                  : "Archive " + x.title
                              }
                              aria-label={
                                confirm()?.id === x.id
                                  ? "Confirm archive " + x.title
                                  : "Archive " + x.title
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                void archive(x, e.currentTarget);
                              }}
                            >
                              <Archive />
                            </button>
                          </Show>
                        </div>
                      );
                    }}
                  </For>
                </Show>
              </div>
            </Show>
          </div>
          <Show when={visibleWatcherError()}>
            {(err) => (
              <div
                class="sidebar-watcher-notice"
                role="status"
                data-config-watcher-notice
              >
                <div class="sidebar-watcher-notice-row">
                  <CircleAlert class="sidebar-watcher-notice-icon" />
                  <div class="sidebar-watcher-notice-body">
                    <div class="sidebar-watcher-notice-title">
                      Config watch paused
                    </div>
                    <div class="sidebar-watcher-notice-sub">
                      Manual <code>/daemon-reload</code> still works.
                    </div>
                  </div>
                  <button
                    type="button"
                    class="sidebar-watcher-notice-close"
                    title="Dismiss"
                    aria-label="Dismiss config watch notice"
                    onClick={() => {
                      setDismissedWatcherErrorKey(err().key);
                      setWatcherDetailsOpen(false);
                    }}
                  >
                    <X />
                  </button>
                </div>
                <Show when={watcherDetailsOpen()}>
                  <div class="sidebar-watcher-notice-details">
                    {err().configPath
                      ? `${err().configPath}: ${err().error}`
                      : err().error}
                  </div>
                </Show>
                <div class="sidebar-watcher-notice-actions">
                  <button
                    type="button"
                    class="sidebar-watcher-notice-link"
                    onClick={() => setWatcherDetailsOpen((open) => !open)}
                  >
                    {watcherDetailsOpen() ? "Hide details" : "Details"}
                  </button>
                </div>
              </div>
            )}
          </Show>
          <Show when={showSidebarUpdateButton()}>
            {(() => {
              const st = () => effectiveUpdateStatus();
              const snap = () => updateState();
              const pct = () => snap()?.progress_percent;
              const target = () => snap()?.target_version;
              const isBusy = () =>
                st() === "downloading" || st() === "installing";
              const isError = () => st() === "error";
              const label = () => {
                if (st() === "installing") return "Installing…";
                if (st() === "downloading") {
                  const p = pct();
                  return typeof p === "number"
                    ? `Downloading… ${p}%`
                    : "Downloading…";
                }
                if (isError()) return "Update failed · Retry";
                return "Update available";
              };
              const tooltip = () => {
                if (isError()) {
                  return localUpdateError() || snap()?.error || "Update failed";
                }
                if (target()) return `Update available (${target()})`;
                return label();
              };
              return (
                <div class="sidebar-update-wrap">
                  <button
                    type="button"
                    class="sidebar-update-btn"
                    classList={{
                      "is-busy": isBusy(),
                      "is-error": isError(),
                    }}
                    data-sidebar-update-btn
                    data-update-status={st()}
                    title={tooltip()}
                    aria-label={label()}
                    disabled={isBusy()}
                    onClick={() => void startInstallUpdate()}
                  >
                    <Show
                      when={isBusy()}
                      fallback={
                        <Show when={isError()} fallback={<ArrowUpCircle />}>
                          <CircleAlert />
                        </Show>
                      }
                    >
                      <LoaderCircle class="spin" />
                    </Show>
                    <span class="truncate">{label()}</span>
                  </button>
                </div>
              );
            })()}
          </Show>
          <div class="row sidebar-footer">
            <button title="Settings" aria-label="Settings" onClick={() => dialog("Appearance")}>
              <Settings />
              <span class="truncate">Settings</span>
            </button>
          </div>
        </aside>
        <div
          class="sidebar-resize"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize left sidebar"
          aria-valuemin={LEFT_SIDEBAR_MIN}
          aria-valuemax={clampRenderedLeftSidebarWidth(
            LEFT_SIDEBAR_MAX,
            viewportWidth(),
          )}
          aria-valuenow={liveLeftSidebarAriaValueNow()}
          data-left-sidebar-resizer
          classList={{ dragging: draggingLeftResize() }}
          onPointerDown={startLeftResize}
          onKeyDown={onLeftResizeKeyDown}
          onDblClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            resetLeftSidebarWidth();
          }}
        />
      </Show>
      <div class="shell-main">
        <Show
          when={current()?.id}
          keyed
          fallback={
            <>
              <div class="bar workbench-bar" data-tauri-drag-region />
              {renderTopBanners()}
              <div class="empty session-empty" data-session-empty>
              <div class="session-empty-card">
                <h2 class="session-empty-title">No open sessions</h2>
                <p class="session-empty-sub muted">
                  Start a new conversation, open a project, or resume an archived session.
                </p>
                <div class="session-empty-actions">
                  <button
                    type="button"
                    class="primary"
                    data-empty-new-session
                    onClick={() => act("newSession")}
                  >
                    <SquarePen />
                    <span>New session</span>
                    <kbd>{pretty(binding("newSession"))}</kbd>
                  </button>
                  <button
                    type="button"
                    data-empty-open-project
                    onClick={() => act("projectPicker")}
                  >
                    <FolderOpen />
                    <span>Open project</span>
                    <kbd>{pretty(binding("projectPicker"))}</kbd>
                  </button>
                  <button
                    type="button"
                    data-empty-archived-sessions
                    onClick={() => dialog("Archive")}
                  >
                    <Archive />
                    <span>Archived sessions</span>
                    <Show when={c.archived().length > 0}>
                      <span class="session-empty-count">
                        {c.archived().length}
                      </span>
                    </Show>
                  </button>
                </div>
              </div>
            </div>
            </>
          }
        >
          {(sid) => (
            <Workbench
              session={c.sessions().find((x) => x.id === sid)!}
              client={c}
              banner={renderTopBanners()}
              register={(a) => (api = a)}
              renderPane={(pane, opts) =>
                p.render(current()!, pane, () => api, {
                  ...opts,
                  autoResumeSeq: () => {
                    const intent = autoResumeIntent();
                    return intent && intent.id === sid ? intent.seq : 0;
                  },
                })
              }
              onLayoutChange={setWorkbenchLayout}
              onOpenSearch={(initialQuery) => {
                setPaletteInitialQuery(initialQuery?.trim() ?? "");
                dialog("Search sessions");
              }}
              onRecentFile={(relPath) =>
                recordRecentFile(
                  c.sessions().find((x) => x.id === sid),
                  relPath,
                )
              }
              onOpenSessionMenu={(opts) => {
                setProjMenu(null);
                setFilterMenuOpen(false);
                if (opts.anchor && ctxMenu()?.anchor === opts.anchor) {
                  closeCtxMenu();
                  return;
                }
                setCtxMenu({
                  x: opts.x,
                  y: opts.y,
                  anchor: opts.anchor ?? null,
                  ids: [sid],
                  invoker: opts.invoker ?? opts.anchor ?? null,
                });
              }}
            />
          )}
        </Show>
      </div>
      <Show when={confirmAnchor() ? confirm() : undefined}>
        {(armed) => (
          <Portal mount={shellEl}>
            <div
              id="archive-confirm-popover"
              ref={(el) => {
                setConfirmPopoverEl(el);
                onCleanup(() =>
                  setConfirmPopoverEl((cur) => (cur === el ? undefined : cur)),
                );
              }}
              class="archive-confirm-popover"
              data-archive-confirm-popover
              role="tooltip"
              style={{
                left: `${confirmPopoverPos().left}px`,
                top: `${confirmPopoverPos().top}px`,
              }}
            >
              {formatArchiveRiskPopoverText(armed().risk)}
            </div>
          </Portal>
        )}
      </Show>
      <Show when={alert()}>
        <div role="status" class="toast">
          <div class="toast-body">
            <span class="toast-message">{toastMessage()}</span>
            <Show when={confirm() || confirmBatch() || undo()}>
              <div class="row">
                <Show when={confirm()}>
                  {(armed) => (
                    <button
                      class="danger"
                      onClick={() => {
                        const live = c
                          .sessions()
                          .find((s) => s.id === armed().id);
                        if (live) void archive(live);
                      }}
                    >
                      Stop &amp; archive
                      {binding("archive") ? ` ${pretty(binding("archive"))}` : ""}
                    </button>
                  )}
                </Show>
                <Show when={confirmBatch()}>
                  {(batch) => (
                    <button
                      class="danger"
                      onClick={() => void archiveBatch(batch().ids)}
                    >
                      Stop &amp; archive {batch().ids.length} sessions
                    </button>
                  )}
                </Show>
                <Show when={undo()}>
                  <button onClick={() => restore(undo())}>Undo</button>
                </Show>
              </div>
            </Show>
          </div>
          <button
            type="button"
            class="toast-dismiss"
            title="Dismiss"
            aria-label="Dismiss"
            onClick={clear}
          >
            <X />
          </button>
        </div>
      </Show>
      <Show when={modal() === "Search sessions"}>
        <CommandPalette
          sessions={c.sessions()}
          currentSessionId={current()?.id}
          hasSession={!!current()}
          initialQuery={paletteInitialQuery()}
          extraActions={paletteExtraActions()}
          fetchHistory={c.history}
          catalogCacheKey={recentFilesKeyOf(current()) || undefined}
          fetchFiles={
            c.fsCatalog && current()
              ? () => c.fsCatalog!(current()!)
              : undefined
          }
          recentFiles={recentFilesForSession(current())}
          searchConversations={c.searchConversations}
          onSelectSession={(id) => go(id, { autoResume: true })}
          onResumeHistory={(entry) => void resumeHistory(entry)}
          onOpenFile={(relPath, opts) =>
            api?.openFile(relPath, { pin: opts?.pin })
          }
          onSelectSearchHit={(hit) => void jumpToSearchHit(hit)}
          mount={shellEl}
          restoreFocus={activeComposer}
          onClose={() => dialog()}
        />
      </Show>
      <Show when={modal() && modal() !== "Search sessions"}>
        <Modal
          mount={shellEl}
          backdropClass="overlay"
          dialogClass={
            settings()
              ? "modal settings-modal"
              : modal() === "Archive"
                ? "modal archive-modal"
                : modal() === "Open project"
                  ? "modal picker-modal"
                  : "modal"
          }
          ariaLabel={settings() ? "Settings" : modal()}
          initialFocus={() => shellEl?.querySelector<HTMLElement>(
            preserveSettingsTabFocus
              ? ".settings-tabs [aria-selected=true], .modal [data-modal-primary], .modal [data-host-select-form] input"
              : ".modal [data-modal-primary], .modal [data-shortcut-search], .settings-tabs [aria-selected=true], .modal [data-host-select-form] input",
          )}
          skipRestore={() => skipRestore}
          onClose={closeShellModal}
          onKeyDown={modalKey}
        >
            <div class={settings() ? "row settings-header" : "row modal-header"}>
              <strong class="fill">{settings() ? "Settings" : modal()}</strong>
              <button title="Close" aria-label="Close" onClick={() => dialog()}>
                <X />
              </button>
            </div>
            <Show when={settings()}>
              <div class="settings-layout" data-settings-layout>
                <div
                  class="settings-tabs settings-rail"
                  role="tablist"
                  aria-label="Settings"
                  aria-orientation="vertical"
                >
                  <For each={SETTINGS_TABS}>
                    {(tab) => (
                      <button
                        type="button"
                        id={settingsTabDomId(tab.id)}
                        role="tab"
                        aria-selected={modal() === tab.id}
                        tabIndex={modal() === tab.id ? 0 : -1}
                        data-settings-tab={tab.id}
                        onClick={() => dialog(tab.id)}
                      >
                        <span class="settings-tab-icon" aria-hidden="true">
                          {tab.icon()}
                        </span>
                        <span class="truncate">{tab.label}</span>
                      </button>
                    )}
                  </For>
                </div>
                <div
                  class="settings-pane scroll"
                  role="tabpanel"
                  aria-labelledby={settingsTabDomId(modal())}
                >
                  <Show when={modal() === "Appearance"}>
                    <div class="settings-panel-group">
                      <h3 class="settings-group-head">Display</h3>
                      <div class="row font-size-bar" role="group" aria-label="Font size">
                        <small class="muted fill">Font size</small>
                        <button
                          type="button"
                          data-font-size-dec
                          title={shortcutTitle("Decrease font size", "zoomOut")}
                          disabled={fontSizePx() <= MIN_FONT_SIZE_PX}
                          onClick={() => applyFontSizePx(fontSizePx() - 1)}
                        >
                          −
                        </button>
                        <span class="font-size-value" data-font-size-value>
                          {fontSizePx()}px
                        </span>
                        <button
                          type="button"
                          data-font-size-inc
                          title={shortcutTitle("Increase font size", "zoomIn")}
                          disabled={fontSizePx() >= MAX_FONT_SIZE_PX}
                          onClick={() => applyFontSizePx(fontSizePx() + 1)}
                        >
                          +
                        </button>
                        <Show when={fontSizePx() !== DEFAULT_FONT_SIZE_PX}>
                          <button
                            type="button"
                            data-font-size-reset
                            title={shortcutTitle("Reset font size", "zoomReset")}
                            onClick={() => applyFontSizePx(DEFAULT_FONT_SIZE_PX)}
                          >
                            Reset
                          </button>
                        </Show>
                      </div>
                      <SegmentedRadioGroup
                        ariaLabel="Theme variant"
                        label={<small class="muted fill">Variant</small>}
                        value={themeVariantPref()}
                        options={[
                          {
                            value: "auto" as const,
                            label: "Auto",
                            attrs: { "data-theme-variant": "auto" },
                          },
                          {
                            value: "dark" as const,
                            label: "Dark",
                            attrs: { "data-theme-variant": "dark" },
                          },
                          {
                            value: "light" as const,
                            label: "Light",
                            attrs: { "data-theme-variant": "light" },
                          },
                        ]}
                        onChange={(v) => applyVariantPref(v)}
                      />
                    </div>
                    <div class="settings-panel-group">
                      <h3 class="settings-group-head">Theme</h3>
                      <div class="theme-list">
                        <For each={themes()}>
                          {(t) => {
                            const swatches = () => themeSwatches(t, resolvedVariant());
                            const isActive = () => t.id === theme();
                            return (
                              <button
                                type="button"
                                class="theme-choice-row"
                                data-theme-choice={t.id}
                                classList={{ chosen: isActive() }}
                                onClick={() => applyThemePref(t.id)}
                              >
                                <span class="theme-swatches" data-theme-swatches aria-hidden="true">
                                  <For each={swatches()}>
                                    {(color) => (
                                      <span
                                        class="theme-swatch"
                                        style={{ background: color }}
                                      />
                                    )}
                                  </For>
                                </span>
                                <span class="fill truncate theme-choice-title">{t.title}</span>
                                <small class="muted theme-choice-id">
                                  {t.source === "polytoken_user" ? "User · " : ""}
                                  {t.id}
                                </small>
                                <span class="theme-check" aria-hidden="true">
                                  <Show when={isActive()}>
                                    <Check />
                                  </Show>
                                </span>
                              </button>
                            );
                          }}
                        </For>
                      </div>
                      <Show
                        when={
                          themePrefOverride() !== null ||
                          variantPrefOverride() !== null
                        }
                      >
                        <button
                          type="button"
                          class="theme-reset-btn"
                          data-theme-reset
                          onClick={() => resetThemePrefs()}
                        >
                          Follow Polytoken config
                        </button>
                      </Show>
                    </div>
                    <div class="settings-panel-group">
                      <h3 class="settings-group-head">Transcript</h3>
                      <SwitchRow
                        label="Inline HTML skill"
                        description="Teach agents how to embed HTML widgets in Polytome. Changes apply only to new local sessions."
                        checked={bundlePolytomeSkills()}
                        attrs={{ "data-bundle-polytome-skills": "" }}
                        onChange={(checked) =>
                          updatePref({ bundle_polytome_skills: checked })
                        }
                      />
                    </div>
                  </Show>
                  <Show when={modal() === "Notifications"}>
                    <div class="settings-section settings-section-flat" data-notifications-settings>
                      <div class="settings-field-block">
                        <SegmentedRadioGroup
                          ariaLabel="Turn completion notifications"
                          label={
                            <span class="settings-switch-label fill">
                              Turn alerts
                            </span>
                          }
                          value={notifTurnMode()}
                          options={[
                            {
                              value: "off" as const,
                              label: "Off",
                              attrs: { "data-notif-turn-mode": "off" },
                            },
                            {
                              value: "unfocused" as const,
                              label: "Unfocused",
                              attrs: { "data-notif-turn-mode": "unfocused" },
                            },
                            {
                              value: "always" as const,
                              label: "Always",
                              attrs: { "data-notif-turn-mode": "always" },
                            },
                          ]}
                          onChange={(mode) =>
                            updatePref({ notifications_turn_mode: mode })
                          }
                        />
                        <small class="settings-switch-desc">
                          Choose when desktop notifications appear after a turn completes.
                        </small>
                      </div>
                      <SwitchRow
                        label="Permission alerts"
                        description="Notify when a session pauses waiting for tool approval."
                        checked={notifPermissionsEnabled()}
                        attrs={{ "data-notif-permissions": "" }}
                        onChange={(checked) =>
                          updatePref({ notifications_permissions_enabled: checked })
                        }
                      />
                      <SwitchRow
                        label="Question alerts"
                        description="Notify when an agent asks a clarifying question."
                        checked={notifQuestionsEnabled()}
                        attrs={{ "data-notif-questions": "" }}
                        onChange={(checked) =>
                          updatePref({ notifications_questions_enabled: checked })
                        }
                      />
                      <div class="row settings-select-row">
                        <div class="settings-switch-text">
                          <span class="settings-switch-label">Notification sound</span>
                          <small class="settings-switch-desc">
                            Audio cue played when desktop alerts fire.
                          </small>
                        </div>
                        <Select<NotificationSound>
                          class="settings-sound-select"
                          size="sm"
                          ariaLabel="Notification sound"
                          attrs={{ "data-notif-sound": "" }}
                          value={notifSound()}
                          options={NOTIFICATION_SOUNDS}
                          mount={shellEl}
                          onChange={(nextSound) => {
                            updatePref({ notifications_sound: nextSound });
                            if (nextSound !== "none") {
                              void c.previewNotificationSound?.(nextSound).catch(() => {});
                            }
                          }}
                        />
                      </div>
                      <SwitchRow
                        label="Prevent sleep while running"
                        description="Keep your Mac awake while an agent turn is actively running."
                        checked={preventSleepWhileRunning()}
                        attrs={{ "data-prevent-sleep": "" }}
                        onChange={(checked) =>
                          updatePref({ prevent_sleep_while_running: checked })
                        }
                      />
                    </div>
                  </Show>
                  <Show when={modal() === "Shortcuts"}>
                    <div class="shortcuts-pane">
                      <div class="shortcuts-search-wrap">
                        <Search class="shortcuts-search-icon" aria-hidden="true" />
                        <input
                          type="text"
                          class="shortcuts-search-input"
                          data-shortcut-search
                          aria-label="Filter shortcuts"
                          placeholder="Filter shortcuts…"
                          value={shortcutQuery()}
                          onInput={(e) => setShortcutQuery(e.currentTarget.value)}
                        />
                        <Show when={shortcutQuery().length > 0}>
                          <button
                            type="button"
                            class="shortcuts-search-clear"
                            aria-label="Clear shortcut filter"
                            onClick={() => setShortcutQuery("")}
                          >
                            <X />
                          </button>
                        </Show>
                      </div>
                      <Show when={recordError()}>
                        <div class="shortcut-conflict-banner" role="alert" data-shortcut-conflict-banner>
                          <CircleAlert class="shortcut-conflict-icon" aria-hidden="true" />
                          <span class="fill" data-shortcut-error>
                            {recordError()}
                          </span>
                          <Show when={recordConflict()?.replaceable}>
                            <button
                              type="button"
                              class="shortcut-replace-btn"
                              data-shortcut-replace
                              onClick={() => {
                                const conflict = recordConflict();
                                if (!conflict) return;
                                if (rebindReplace(conflict.action, conflict.chord)) {
                                  setRecordingAction(undefined);
                                  setRecordError("");
                                  setRecordConflict(null);
                                }
                              }}
                            >
                              Replace
                            </button>
                          </Show>
                        </div>
                      </Show>
                      {(() => {
                        const filtered = createMemo(() => {
                          const q = shortcutQuery().trim().toLowerCase();
                          const all = listCommands();
                          if (!q) return all;
                          return all.filter((cmd) => {
                            const keyText = cmd.keys[0] ? pretty(cmd.keys[0]).toLowerCase() : "unbound";
                            return `${cmd.title} ${cmd.category} ${cmd.keywords ?? ""} ${keyText}`
                              .toLowerCase()
                              .includes(q);
                          });
                        });
                        const grouped = createMemo(() => {
                          const byCat = new Map<CommandCategory, ReturnType<typeof listCommands>>();
                          for (const cmd of filtered()) {
                            const list = byCat.get(cmd.category) ?? [];
                            list.push(cmd);
                            byCat.set(cmd.category, list);
                          }
                          return COMMAND_CATEGORIES.filter((cat) => (byCat.get(cat)?.length ?? 0) > 0).map(
                            (cat) => ({ category: cat, commands: byCat.get(cat)! }),
                          );
                        });
                        return (
                          <Show
                            when={grouped().length > 0}
                            fallback={<p class="muted shortcuts-empty">No matching shortcuts</p>}
                          >
                            <For each={grouped()}>
                              {(group) => (
                                <div class="shortcut-group" data-shortcut-category={group.category}>
                                  <h3 class="settings-group-head">{group.category}</h3>
                                  <For each={group.commands}>
                                    {(cmd) => {
                                      const rebindable = cmd.rebindable && isBuiltInCommand(cmd.id);
                                      const isRecording = () => record() === cmd.id;
                                      return (
                                        <button
                                          type="button"
                                          class="result shortcut-row"
                                          classList={{ recording: isRecording() }}
                                          data-command-id={cmd.id}
                                          data-recording={isRecording() ? "true" : undefined}
                                          data-readonly-shortcut={rebindable ? undefined : "true"}
                                          disabled={!rebindable}
                                          title={
                                            isRecording()
                                              ? "Press a shortcut, Backspace to unbind, or Esc to cancel"
                                              : rebindable
                                                ? "Click to record shortcut"
                                                : "Read-only shortcut"
                                          }
                                          onClick={() => {
                                            if (!cmd.rebindable || !isBuiltInCommand(cmd.id)) return;
                                            setRecordingAction(cmd.id);
                                            setRecordError("");
                                            setRecordConflict(null);
                                          }}
                                        >
                                          <span class="fill truncate">{cmd.title}</span>
                                          <Show when={isRecording()}>
                                            <small class="shortcut-recording-hint">⌫ unbind</small>
                                          </Show>
                                          <kbd classList={{ unbound: !isRecording() && !cmd.keys[0] }}>
                                            {isRecording()
                                              ? "Press shortcut…"
                                              : cmd.keys[0]
                                                ? pretty(cmd.keys[0])
                                                : "Unbound"}
                                          </kbd>
                                        </button>
                                      );
                                    }}
                                  </For>
                                </div>
                              )}
                            </For>
                          </Show>
                        );
                      })()}
                      <div class="shortcuts-footer">
                        <button
                          type="button"
                          data-reset-shortcuts
                          onClick={() => {
                            resetKeys();
                            setRecordingAction(undefined);
                            setRecordError("");
                            setRecordConflict(null);
                          }}
                        >
                          Reset shortcuts
                        </button>
                      </div>
                    </div>
                  </Show>
                  <Show when={modal() === "SSH Hosts"}>
                    <div class="ssh-hosts-pane" data-ssh-hosts-pane>
                      <Show when={returnToPicker()}>
                        <button
                          type="button"
                          class="host-back-btn"
                          onClick={() => resumePicker()}
                        >
                          <ArrowLeft /> Open project
                        </button>
                      </Show>
                      <div class="host-list">
                        <For
                          each={c.hosts?.() ?? []}
                          fallback={<p class="muted">No hosts configured yet.</p>}
                        >
                          {(h) => {
                            const alias = () => h.host_id.replace(/^ssh:/, "");
                            const isArmed = () => armedRemoveHost() === alias();
                            const stateTone = () => {
                              if (h.is_local) return "connected";
                              const st = h.connection_state ?? "disconnected";
                              if (st === "connected") return "connected";
                              if (st === "connecting" || st === "reconnecting") return "connecting";
                              return "error";
                            };
                            return (
                              <div class="row host-row" data-host-row={h.host_id}>
                                <span
                                  class={`host-status-dot is-${stateTone()}`}
                                  data-host-status-dot={stateTone()}
                                  aria-hidden="true"
                                />
                                <div class="host-row-info fill">
                                  <span class="host-row-label truncate">
                                    {h.label}
                                    <small class="muted"> · {h.host_id}</small>
                                  </span>
                                  <small class="host-row-state muted truncate">
                                    {hostState(h)}
                                  </small>
                                </div>
                                <Show when={!h.is_local}>
                                  <div class="row host-row-actions">
                                    <Show when={!isArmed()}>
                                      <button
                                        type="button"
                                        data-host-reconnect={alias()}
                                        title={`Reconnect ${h.label}`}
                                        disabled={savingHosts()}
                                        onClick={() => void triggerHostReconnect(h.host_id)}
                                      >
                                        <RotateCw />
                                        Reconnect
                                      </button>
                                      <button
                                        type="button"
                                        data-host-edit={alias()}
                                        disabled={savingHosts()}
                                        onClick={() => {
                                          setArmedRemoveHost(null);
                                          manageHosts(alias(), returnToPicker());
                                        }}
                                      >
                                        Edit
                                      </button>
                                      <button
                                        type="button"
                                        class="danger-ghost"
                                        data-host-remove={alias()}
                                        disabled={savingHosts() || !!editingHost()}
                                        title={"Remove host " + h.label}
                                        onClick={() => setArmedRemoveHost(alias())}
                                      >
                                        Remove
                                      </button>
                                    </Show>
                                    <Show when={isArmed()}>
                                      <button
                                        type="button"
                                        class="danger"
                                        data-host-confirm-remove={alias()}
                                        disabled={savingHosts()}
                                        onClick={() => {
                                          setArmedRemoveHost(null);
                                          void saveHosts(
                                            sshHosts().filter(
                                              ({ alias: a }) => "ssh:" + a !== h.host_id,
                                            ),
                                          );
                                        }}
                                      >
                                        Confirm remove
                                      </button>
                                      <button
                                        type="button"
                                        data-host-cancel-remove={alias()}
                                        onClick={() => setArmedRemoveHost(null)}
                                      >
                                        Cancel
                                      </button>
                                    </Show>
                                  </div>
                                </Show>
                              </div>
                            );
                          }}
                        </For>
                      </div>
                      <HostForm />
                    </div>
                  </Show>
                  <Show when={modal() === "Updates"}>
                    {(() => {
                      const st = () => effectiveUpdateStatus();
                      const snap = () => updateState();
                      const pct = () => snap()?.progress_percent;
                      const isDisabled = () => st() === "disabled";
                      const isBusy = () =>
                        st() === "checking" ||
                        st() === "downloading" ||
                        st() === "installing";
                      const isAwaitingInstallRecovery = () =>
                        snap()?.status === "ready_to_install";
                      const canInstall = () =>
                        st() === "available" ||
                        (st() === "error" &&
                          Boolean(
                            localUpdateError() !== null ||
                              snap()?.target_version,
                          ));
                      const statusText = () => {
                        switch (st()) {
                          case "disabled":
                            return `Disabled (${snap()?.disabled_reason || "development build"})`;
                          case "idle":
                            return "Up to date";
                          case "checking":
                            return "Checking…";
                          case "available":
                            return snap()?.target_version
                              ? `Update available (${snap()!.target_version})`
                              : "Update available";
                          case "downloading":
                            return typeof pct() === "number"
                              ? `Downloading… ${pct()}%`
                              : "Downloading…";
                          case "installing":
                            return "Installing…";
                          case "error":
                            return (
                              localUpdateError() ||
                              snap()?.error ||
                              "Update failed"
                            );
                        }
                      };
                      return (
                        <div class="settings-panel-group" data-updates-panel>
                          <h3 class="settings-group-head">App Updates</h3>
                          <div class="updates-meta-list">
                            <div class="row updates-meta-row">
                              <small class="muted fill">Version</small>
                              <code data-update-version>
                                {snap()?.current_version ?? "0.1.0"}
                              </code>
                            </div>
                            <div class="row updates-meta-row">
                              <small class="muted fill">Commit</small>
                              <code data-update-commit>
                                {snap()?.commit_sha ?? "dev"}
                              </code>
                            </div>
                            <div class="row updates-meta-row">
                              <small class="muted fill">Status</small>
                              <span
                                class="updates-status-text"
                                classList={{ "is-error": st() === "error" }}
                                data-update-status-text
                              >
                                {statusText()}
                              </span>
                            </div>
                          </div>
                          <div class="row updates-actions">
                            <button
                              type="button"
                              data-update-check-btn
                              disabled={
                                isDisabled() ||
                                isBusy() ||
                                isAwaitingInstallRecovery()
                              }
                              title={
                                isAwaitingInstallRecovery()
                                  ? "Finish or retry installing the downloaded update first."
                                  : undefined
                              }
                              onClick={() => void triggerCheckForUpdate()}
                            >
                              <RotateCw
                                classList={{ spin: st() === "checking" }}
                              />
                              <span>Check for updates</span>
                            </button>
                            <Show when={canInstall()}>
                              <button
                                type="button"
                                class="primary"
                                data-update-install-btn
                                disabled={
                                  st() === "downloading" ||
                                  st() === "installing"
                                }
                                onClick={() => void startInstallUpdate()}
                              >
                                {st() === "error" ? "Retry" : "Install update"}
                              </button>
                            </Show>
                          </div>
                        </div>
                      );
                    })()}
                  </Show>
                </div>
              </div>
            </Show>
            <Show when={modal() === "Open project"}>
              <div class="row picker-toolbar">
                <input
                  class="fill"
                  data-modal-primary
                  aria-label="Search projects or enter path"
                  placeholder={
                    remotePicker()
                      ? "Remote project or path (/ or ~/…)"
                      : "Project name or path…"
                  }
                  value={query()}
                  onInput={(e) => {
                    search(e.currentTarget.value);
                    resetModalKbdIdx(0);
                  }}
                />
                <Select
                  class="picker-host-select"
                  size="sm"
                  ariaLabel="Device or host"
                  attrs={{ "data-host-select": "" }}
                  value={pickerHost()}
                  mount={shellEl}
                  options={[
                    { value: "local", label: "This Mac" },
                    ...sshHosts().map(
                      ({ alias }): SelectOption => ({
                        value: "ssh:" + alias,
                        label: "SSH · " + alias,
                      }),
                    ),
                    ...(c.configure
                      ? [
                          {
                            value: "manage",
                            label: "Manage SSH hosts…",
                            separatorBefore: true,
                          } satisfies SelectOption,
                        ]
                      : []),
                  ]}
                  onChange={(value) => {
                    if (value === "manage") manageHosts("", true);
                    else selectPickerHost(value);
                  }}
                />
                <Show when={c.pickFolder && !remotePicker()}>
                  <button
                    type="button"
                    data-pick-folder
                    onClick={() => {
                      void c.pickFolder!()
                        .then((picked) => {
                          if (!picked) return;
                          pickProjectFromModal({
                            hostId: "local",
                            hostLabel: "local",
                            projectPath: picked,
                            projectName:
                              picked.split("/").filter(Boolean).at(-1) ||
                              picked,
                          });
                        })
                        .catch((err) => note(formatError(err)));
                    }}
                  >
                    <FolderOpen />
                    Open Folder…
                  </button>
                </Show>
              </div>
              <Show when={pickerHostError()}>
                <div class="picker-error-banner" role="status" data-picker-host-error>
                  <CircleAlert class="picker-error-icon" aria-hidden="true" />
                  <span class="fill">
                    SSH connection failed. {pickerHostError()}
                  </span>
                  <button
                    type="button"
                    class="picker-error-action"
                    onClick={() => void triggerHostReconnect(pickerHost())}
                  >
                    <RotateCw />
                    Reconnect
                  </button>
                </div>
              </Show>
              <div class="picker-list scroll" ref={pickerListEl}>
                <Show when={projectsLoading() && projectMatches().length === 0}>
                  <div class="picker-loading" data-picker-loading>
                    <LoaderCircle class="spin" />
                    <span>Loading projects…</span>
                  </div>
                </Show>
                <Show when={!projectsLoading() || projectMatches().length > 0}>
                  {(() => {
                    const isEmptyQuery = () => !query().trim();
                    const hasGroups = () => {
                      if (!isEmptyQuery()) return false;
                      const list = projectMatches();
                      const hasRecent = list.some(
                        (item) => item.source === "active" || item.source === "recent",
                      );
                      const hasOther = list.some(
                        (item) => item.source !== "active" && item.source !== "recent",
                      );
                      return hasRecent && hasOther;
                    };
                    const orderedItems = createMemo(() => {
                      const list = projectMatches();
                      if (!hasGroups()) {
                        return list.map((item, idx) => ({
                          item,
                          idx,
                          section: null as "Recent" | "Projects" | null,
                        }));
                      }
                      const recent = list.filter(
                        (item) => item.source === "active" || item.source === "recent",
                      );
                      const others = list.filter(
                        (item) => item.source !== "active" && item.source !== "recent",
                      );
                      const combined = [
                        ...recent.map((item, j) => ({
                          item,
                          idx: j,
                          section: j === 0 ? ("Recent" as const) : null,
                        })),
                        ...others.map((item, j) => ({
                          item,
                          idx: recent.length + j,
                          section: j === 0 ? ("Projects" as const) : null,
                        })),
                      ];
                      return combined;
                    });
                    return (
                      <For
                        each={orderedItems()}
                        fallback={
                          <p class="muted picker-empty">
                            {remotePicker()
                              ? "Type a remote path starting with / or ~/ to open"
                              : "Type a project path to open"}
                          </p>
                        }
                      >
                        {(entry) => (
                          <>
                            <Show when={entry.section}>
                              {(sec) => (
                                <h3 class="modal-section picker-section-head">
                                  {sec()}
                                </h3>
                              )}
                            </Show>
                            <button
                              type="button"
                              class="result project-result"
                              data-project-option={
                                entry.item.dest.hostId + ":" + entry.item.dest.projectPath
                              }
                              data-manual-project={entry.item.isManual ? "true" : undefined}
                              data-kbd-focus={
                                entry.idx === modalKbdIdx() ? "true" : undefined
                              }
                              classList={{ chosen: entry.idx === modalKbdIdx() }}
                              onMouseMove={(e) =>
                                modalHover.onMove(e, () => setModalKbdIdx(entry.idx))
                              }
                              onClick={() => pickProjectFromModal(entry.item.dest)}
                            >
                              <Folder />
                              <span class="project-col fill truncate">
                                <span class="project-title truncate">
                                  {entry.item.isManual
                                    ? `Open "${entry.item.dest.projectPath}"`
                                    : highlightMatch(entry.item.dest.projectName, query())}
                                </span>
                                <small class="project-path truncate">
                                  {entry.item.isManual
                                    ? entry.item.dest.projectPath
                                    : highlightMatch(entry.item.dest.projectPath, query())}
                                </small>
                              </span>
                              <small class="truncate picker-host">
                                {entry.item.dest.hostId === "local"
                                  ? "Local"
                                  : "SSH · " + entry.item.dest.hostLabel}
                              </small>
                            </button>
                          </>
                        )}
                      </For>
                    );
                  })()}
                </Show>
              </div>
              <Show when={!remotePicker()}>
                <div class="row picker-foot">
                  <button
                    type="button"
                    data-toggle-roots
                    onClick={() => {
                      setRootsDraft(projectRoots().join(", "));
                      setRootsOpen(!rootsOpen());
                    }}
                  >
                    <SlidersHorizontal />
                    Roots ({projectRoots().join(", ") || "~/src"})
                  </button>
                  <Show when={projectsLoading() && projectMatches().length > 0}>
                    <span class="picker-foot-status muted">
                      <LoaderCircle class="spin" />
                      Scanning…
                    </span>
                  </Show>
                  <Show when={rootsSaved()}>
                    <span class="roots-saved-badge" data-roots-saved role="status">
                      <Check />
                      Saved
                    </span>
                  </Show>
                </div>
              </Show>
              <Show when={rootsOpen()}>
                <form
                  class="roots-editor-wrap"
                  data-roots-editor
                  onSubmit={(e) => {
                    e.preventDefault();
                    const parsed = rootsDraft()
                      .split(/[,\n]+/)
                      .map((s) => s.trim())
                      .filter(Boolean);
                    const next = parsed.length ? parsed : ["~/src"];
                    setProjectRoots(next);
                    setRootsOpen(false);
                    setRootsSaved(true);
                    clearTimeout(rootsSavedTimer);
                    rootsSavedTimer = window.setTimeout(() => setRootsSaved(false), 2500);
                    void c
                      .saveProjectRoots?.(next)
                      .then(() => loadProjectsForPicker())
                      .catch((err) => note(formatError(err)));
                  }}
                >
                  <div class="row">
                    <input
                      class="fill"
                      data-project-roots-input
                      aria-label="Project discovery roots"
                      placeholder="~/src, ~/work"
                      value={rootsDraft()}
                      onInput={(e) => setRootsDraft(e.currentTarget.value)}
                    />
                    <button type="submit" class="primary" data-save-roots>
                      Save roots
                    </button>
                  </div>
                  <small class="muted roots-hint">
                    Separate multiple directories with commas (e.g. ~/src, ~/work).
                  </small>
                </form>
              </Show>
            </Show>
            <Show when={modal() === "Archive"}>
              <div class="archive-search-wrap">
                <input
                  data-modal-primary
                  aria-label="Search"
                  placeholder="Search archived & stopped sessions…"
                  value={query()}
                  onInput={(e) => {
                    search(e.currentTarget.value);
                    resetModalKbdIdx(0);
                    fetchHistory(e.currentTarget.value);
                  }}
                />
              </div>
              <div class="archive-list scroll" data-archive-list>
                <Show
                  when={
                    historyLoading() &&
                    historicalMatches().length === 0 &&
                    matches().length === 0
                  }
                >
                  <div class="archive-loading" data-archive-loading>
                    <LoaderCircle class="spin" />
                    <span>Loading sessions…</span>
                  </div>
                </Show>
                <Show when={historicalMatches().length > 0 || !!historyNote()}>
                  <h3 class="modal-section">Past sessions</h3>
                </Show>
                <For each={historicalMatches()}>
                  {(entry, i) => (
                    <button
                      type="button"
                      class="result archive-row"
                      data-kbd-focus={
                        i() === modalKbdIdx() ? "true" : undefined
                      }
                      classList={{ chosen: i() === modalKbdIdx() }}
                      onMouseMove={(e) =>
                        modalHover.onMove(e, () => setModalKbdIdx(i()))
                      }
                      onClick={() => void resumeHistory(entry)}
                    >
                      <History class="archive-row-icon" aria-hidden="true" />
                      <span class="fill truncate">{entry.title}</span>
                      <Show when={entry.host_id && entry.host_id !== "local"}>
                        <span class="archive-host-pill">
                          {hostLabelOf(entry.host_id)}
                        </span>
                      </Show>
                      <small class="archive-project truncate">{entry.project_name}</small>
                      <Show when={parseTimestampMs(entry.last_active_at)}>
                        {(ts) => (
                          <small
                            class="history-time"
                            data-history-time
                            title={formatExactTime(ts())}
                          >
                            {formatRelativeTime(ts(), relativeTimeNow())}
                          </small>
                        )}
                      </Show>
                      <span class="archive-action-cue" aria-hidden="true">
                        Resume
                      </span>
                    </button>
                  )}
                </For>
                <Show when={historyNote()}>
                  <p class="error">{historyNote()}</p>
                </Show>
                <Show when={matches().length > 0}>
                  <h3 class="modal-section">Recently archived</h3>
                </Show>
                <For each={matches()}>
                  {(x, i) => {
                    const rowIdx = () => historicalMatches().length + i();
                    const isRemote = () => hostIdOfSession(x) !== "local";
                    return (
                      <button
                        type="button"
                        class="result archive-row"
                        data-kbd-focus={
                          rowIdx() === modalKbdIdx() ? "true" : undefined
                        }
                        classList={{ chosen: rowIdx() === modalKbdIdx() }}
                        onMouseMove={(e) =>
                          modalHover.onMove(e, () => setModalKbdIdx(rowIdx()))
                        }
                        onClick={() => restore(x.id)}
                      >
                        <ArchiveRestore class="archive-row-icon" aria-hidden="true" />
                        <span class="fill truncate">{x.title}</span>
                        <Show when={isRemote()}>
                          <span class="archive-host-pill">
                            {hostLabelOf(hostIdOfSession(x), x.host)}
                          </span>
                        </Show>
                        <small class="archive-project truncate">{x.project}</small>
                        <span class="archive-action-cue" aria-hidden="true">
                          Restore
                        </span>
                      </button>
                    );
                  }}
                </For>
                <Show
                  when={
                    !historyLoading() &&
                    historicalMatches().length === 0 &&
                    matches().length === 0 &&
                    !historyNote()
                  }
                >
                  <p class="muted archive-empty" data-archive-empty>
                    {query().trim()
                      ? "No matching sessions"
                      : "No archived sessions yet"}
                  </p>
                </Show>
              </div>
            </Show>
        </Modal>
      </Show>
      <Show when={hoverPreview() && hoveredPreviewSession()}>
        {(_) => {
          const previewPos = () => hoverPreviewPos();
          const sess = () => hoveredPreviewSession()!;
          const badge = () => sessionStatusBadge(sess());
          const snoozeEntry = () => snoozedMap()[sess().id];
          const projectLabel = () =>
            sess().host && sess().host !== "local"
              ? `${sess().project} · ${sess().host}`
              : sess().project;
          const previewSnippet = () => {
            const s = sess();
            const v = c.view?.(s.id);
            if (v) {
              for (let i = v.transcript.length - 1; i >= 0; i -= 1) {
                const item = v.transcript[i];
                if (item?.kind !== "turn") continue;
                const txt =
                  item.final_answer_markdown?.trim() ||
                  formatPromptPlainText(item.user_prompt?.text ?? "").trim();
                if (txt) return txt.replace(/\s+/g, " ").slice(0, 180);
              }
            }
            const fallback = (
              s.answer ||
              formatPromptPlainText(s.prompt || "")
            ).trim();
            return fallback ? fallback.replace(/\s+/g, " ").slice(0, 180) : "";
          };
          return (
            <Portal mount={shellEl}>
              <div
                ref={(el) => {
                  setHoverPreviewCardEl(el);
                  onCleanup(() =>
                    setHoverPreviewCardEl((cur) =>
                      cur === el ? undefined : cur,
                    ),
                  );
                }}
                class="session-preview-card"
                data-session-preview-card
                data-session-preview-id={sess().id}
                role="tooltip"
                style={{
                  left: `${previewPos().left}px`,
                  top: `${previewPos().top}px`,
                  "max-height": `${previewPos().maxHeight}px`,
                }}
                onMouseEnter={() => cancelHoverPreviewClose()}
                onMouseLeave={(e) => {
                  const next = e.relatedTarget as Node | null;
                  const anchor = hoverPreview()?.anchor;
                  if (next && anchor?.contains(next)) {
                    cancelHoverPreviewClose();
                    return;
                  }
                  scheduleHoverPreviewDismiss();
                }}
              >
                <div class="session-preview-head">
                  <div
                    class="session-preview-title"
                    data-session-preview-title
                  >
                    {sess().title}
                  </div>
                  <Show when={sess().starred}>
                    <Pin
                      class="session-preview-pin"
                      aria-label="Pinned"
                    />
                  </Show>
                </div>
                <div class="session-preview-meta" data-session-preview-meta>
                  <span class="session-preview-project truncate">
                    {projectLabel()}
                  </span>
                  <div class="session-preview-badges">
                    <Show when={snoozeEntry()}>
                      {(en) => (
                        <span
                          class="session-preview-status"
                          data-tone="snoozed"
                        >
                          Snoozed · {formatSnoozeBadge(en(), relativeTimeNow())}
                        </span>
                      )}
                    </Show>
                    <Show when={sess().isDraft || hasUnsentDraft(sess().id)}>
                      <span class="session-preview-status" data-tone="draft">
                        Draft
                      </span>
                    </Show>
                    <Show when={badge()}>
                      {(b) => (
                        <span
                          class="session-preview-status"
                          data-tone={b().tone}
                          data-session-preview-status
                        >
                          {b().label}
                        </span>
                      )}
                    </Show>
                  </div>
                </div>
                <Show when={sess().lastActiveAtMs}>
                  {(ts) => (
                    <div
                      class="session-preview-time"
                      data-session-preview-time
                    >
                      Active {formatRelativeTime(ts(), relativeTimeNow())} ·{" "}
                      {formatExactTime(ts())}
                    </div>
                  )}
                </Show>
                <Show when={sess().latestFyi}>
                  {(fyi) => (
                    <div
                      class="session-preview-fyi"
                      data-session-preview-fyi
                    >
                      <span class="session-preview-fyi-label">FYI</span>
                      <p class="session-preview-fyi-text">{fyi()}</p>
                    </div>
                  )}
                </Show>
                <Show when={previewSnippet()}>
                  {(snippet) => (
                    <p
                      class="session-preview-snippet"
                      data-session-preview-snippet
                    >
                      {snippet()}
                    </p>
                  )}
                </Show>
              </div>
            </Portal>
          );
        }}
      </Show>
      <Show when={ctxMenu()}>
        {(menu) => {
          const items = (): ContextMenuItem[] => {
            const ids = menu().ids;
            const invoker = menu().invoker;
            const single =
              ids.length === 1
                ? c.sessions().find((s) => s.id === ids[0])
                : undefined;
            const list: ContextMenuItem[] = [];
            if (single && !(single.isDraft && single.launching) && c.rename) {
              const target = single;
              list.push({
                label: "Rename",
                icon: () => <Pencil />,
                shortcut: binding("renameSession")
                  ? pretty(binding("renameSession"))
                  : undefined,
                attrs: { "data-ctx-rename": "" },
                onSelect: () => beginRenameSession(target),
              });
            }
            if (single && !single.isDraft && c.toggleStar) {
              const target = single;
              list.push({
                label: target.starred ? "Unpin" : "Pin",
                icon: () => <Pin />,
                shortcut: binding("togglePin")
                  ? pretty(binding("togglePin"))
                  : undefined,
                attrs: { "data-ctx-toggle-pin": "" },
                onSelect: () => togglePinSession(target),
              });
            }
            if (
              single &&
              !single.isDraft &&
              single.starred &&
              !isSessionSnoozed(single) &&
              c.setPinnedSessionOrder
            ) {
              const target = single;
              const visibleStarred = visibleGroupStarredIds(groupKeyOf(target));
              const idx = visibleStarred.indexOf(target.id);
              if (visibleStarred.length > 1 && idx >= 0) {
                list.push(
                  {
                    label: "Move up",
                    icon: () => <ArrowUp />,
                    disabled: idx === 0,
                    attrs: { "data-ctx-move-pin-up": "" },
                    onSelect: () => movePinnedSession(target, -1, invoker),
                  },
                  {
                    label: "Move down",
                    icon: () => <ArrowDown />,
                    disabled: idx === visibleStarred.length - 1,
                    attrs: { "data-ctx-move-pin-down": "" },
                    onSelect: () => movePinnedSession(target, 1, invoker),
                  },
                );
              }
            }
            if (single && !single.isDraft && c.setUnread) {
              const target = single;
              list.push({
                label: target.unread ? "Mark as read" : "Mark as unread",
                icon: () => (target.unread ? <MailOpen /> : <Mail />),
                shortcut: binding("toggleUnread")
                  ? pretty(binding("toggleUnread"))
                  : undefined,
                attrs: { "data-ctx-toggle-unread": "" },
                onSelect: () => void setSessionUnreadState(target.id, !target.unread),
              });
            }
            if (single) {
              const target = single;
              const mcpServers = c.view?.(target.id)?.catalog.mcp_servers;
              const mcpHealth = mcpServers
                ? summarizeMcpHealth(mcpServers)
                : target.mcpError
                  ? { total: 1, errorCount: 1 }
                  : { total: 0, errorCount: 0 };
              const hasMcpError = mcpHealth.errorCount > 0;
              list.push({
                label: "Session info",
                icon: () => <Info />,
                trailing:
                  mcpHealth.total > 0
                    ? () => (
                        <span
                          class="context-menu-chip"
                          classList={{ "is-warn": hasMcpError }}
                          data-ctx-mcp-chip=""
                          data-tone={hasMcpError ? "warn" : "ok"}
                        >
                          {hasMcpError
                            ? mcpHealth.errorCount === 1
                              ? "1 MCP error"
                              : `${mcpHealth.errorCount} MCP errors`
                            : `${mcpHealth.total} MCP`}
                        </span>
                      )
                    : undefined,
                shortcut: binding("mcpMenu")
                  ? pretty(binding("mcpMenu"))
                  : undefined,
                attrs: {
                  "data-ctx-session-info": "",
                  ...(hasMcpError ? { "data-ctx-mcp-error": "true" } : {}),
                },
                onSelect: () => {
                  if (current()?.id !== target.id) {
                    go(target.id);
                    requestAnimationFrame(() => api?.action("mcpMenu"));
                  } else {
                    api?.action("mcpMenu");
                  }
                },
              });
            }
            if (single && !single.isDraft) {
              const target = single;
              const snoozed = isSessionSnoozed(target);
              const snoozeEntry = snoozed ? snoozedMap()[target.id] : undefined;
              const activePreset: "1h" | "tomorrow" | "until_reply" | null =
                !snoozeEntry
                  ? null
                  : snoozeEntry.kind === "until_reply"
                    ? "until_reply"
                    : snoozeEntry.label === "Tomorrow"
                      ? "tomorrow"
                      : "1h";
              list.push(
                { kind: "separator" },
                {
                  kind: "inline-group",
                  id: "snooze-group",
                  label: "Snooze",
                  icon: () => <Clock />,
                  attrs: { "data-ctx-snooze-row": "" },
                  actions: [
                    {
                      id: "snooze-1h",
                      label: "1h",
                      ariaLabel:
                        activePreset === "1h"
                          ? "Unsnooze (snoozed 1 hour)"
                          : "Snooze 1 hour",
                      title:
                        activePreset === "1h"
                          ? "Click to unsnooze"
                          : "Snooze 1 hour",
                      active: activePreset === "1h",
                      attrs: { "data-ctx-snooze-1h": "" },
                      onSelect: () =>
                        activePreset === "1h"
                          ? unsnoozeSession(target.id)
                          : snoozeSession(target, "1h"),
                    },
                    {
                      id: "snooze-tomorrow",
                      label: "Tmrw",
                      ariaLabel:
                        activePreset === "tomorrow"
                          ? "Unsnooze (snoozed until tomorrow)"
                          : "Snooze until tomorrow",
                      title:
                        activePreset === "tomorrow"
                          ? "Click to unsnooze"
                          : "Snooze until tomorrow",
                      active: activePreset === "tomorrow",
                      attrs: { "data-ctx-snooze-tomorrow": "" },
                      onSelect: () =>
                        activePreset === "tomorrow"
                          ? unsnoozeSession(target.id)
                          : snoozeSession(target, "tomorrow"),
                    },
                    {
                      id: "snooze-reply",
                      label: "Reply",
                      ariaLabel:
                        activePreset === "until_reply"
                          ? "Unsnooze (snoozed until reply)"
                          : "Snooze until reply",
                      title:
                        activePreset === "until_reply"
                          ? "Click to unsnooze"
                          : "Snooze until reply",
                      active: activePreset === "until_reply",
                      attrs: { "data-ctx-snooze-reply": "" },
                      onSelect: () =>
                        activePreset === "until_reply"
                          ? unsnoozeSession(target.id)
                          : snoozeSession(target, "until_reply"),
                    },
                  ],
                },
              );
              if (snoozed) {
                list.push({
                  label: "Unsnooze",
                  icon: () => <Bell />,
                  attrs: { "data-ctx-unsnooze": "" },
                  onSelect: () => unsnoozeSession(target.id),
                });
              }
            }
            const showCopyMarkdown = isMarkdownCopyReady(single);
            const showCopySessionId = !!rawSessionIdOf(single);
            if (showCopyMarkdown || showCopySessionId) {
              list.push({ kind: "separator" });
            }
            if (showCopyMarkdown && single) {
              const target = single;
              list.push({
                label: "Copy as Markdown",
                icon: () => <FileText />,
                attrs: { "data-ctx-copy-markdown": "" },
                onSelect: () => void copyConversationAsMarkdown(target),
              });
            }
            if (showCopySessionId && single) {
              const target = single;
              list.push({
                label: "Copy session ID",
                icon: () => <Copy />,
                attrs: { "data-ctx-copy-session-id": "" },
                onSelect: () => void copySessionId(target),
              });
            }
            list.push(
              { kind: "separator" },
              {
                label:
                  ids.length > 1
                    ? "Archive " + ids.length + " sessions"
                    : "Archive session",
                icon: () => <Archive />,
                shortcut: binding("archive")
                  ? pretty(binding("archive"))
                  : undefined,
                danger: true,
                disabled: !!pending(),
                attrs: { "data-ctx-archive": "" },
                onSelect: () => void archiveBatch(ids),
              },
            );
            if (ids.length > 1) {
              list.push({
                label: "Clear selection",
                icon: () => <X />,
                onSelect: () => setSelected([]),
              });
            }
            return list;
          };
          return (
            <ContextMenu
              x={menu().x}
              y={menu().y}
              anchor={menu().anchor}
              placement={menu().anchor ? "bottom-start" : undefined}
              items={items()}
              invoker={menu().invoker}
              mount={shellEl}
              ariaLabel="Session actions"
              attrs={{ "data-session-context-menu": "" }}
              onClose={() => closeCtxMenu()}
            />
          );
        }}
      </Show>
      <Show when={projMenu()}>
        {(menu) => {
          const items = (): ContextMenuItem[] => {
            const gk = menu().groupKey;
            const pth = menu().path;
            const invoker = menu().invoker;
            const list: ContextMenuItem[] = [];
            if (c.setPinnedProjects) {
              const pinned = isProjectPinned(gk);
              list.push({
                label: pinned ? "Unpin project" : "Pin project",
                icon: () => <Pin />,
                attrs: { "data-toggle-pin-project": "" },
                onSelect: () => togglePinProject(gk),
              });
              if (pinned) {
                const visiblePinned = visiblePinnedProjects();
                const idx = visiblePinned.indexOf(projectPinIdOf(gk));
                if (visiblePinned.length > 1 && idx >= 0) {
                  list.push(
                    {
                      label: "Move up",
                      icon: () => <ArrowUp />,
                      disabled: idx === 0,
                      attrs: { "data-move-project-up": "" },
                      onSelect: () => movePinnedProject(gk, -1, invoker),
                    },
                    {
                      label: "Move down",
                      icon: () => <ArrowDown />,
                      disabled: idx === visiblePinned.length - 1,
                      attrs: { "data-move-project-down": "" },
                      onSelect: () => movePinnedProject(gk, 1, invoker),
                    },
                  );
                }
              }
            }
            if (gk.startsWith("ssh:")) {
              const alias = gk.split("\0")[0].slice(4);
              list.push(
                { kind: "separator" },
                {
                  label: "Edit connection…",
                  icon: () => <Settings />,
                  onSelect: () => manageHosts(alias),
                },
                {
                  label: "Reconnect",
                  icon: () => <RotateCw />,
                  onSelect: () => void triggerHostReconnect(gk.split("\0")[0]!),
                },
              );
            }
            list.push(
              { kind: "separator" },
              {
                label: "Collapse all projects",
                icon: () => <FoldVertical />,
                attrs: { "data-collapse-all-projects": "" },
                onSelect: () => collapseAllProjects(),
              },
              {
                label: "Expand all projects",
                icon: () => <UnfoldVertical />,
                attrs: { "data-expand-all-projects": "" },
                onSelect: () => expandAllProjects(),
              },
            );
            list.push({ kind: "separator" });
            if (menu().canReveal && c.revealInFinder) {
              list.push({
                label: "Reveal in Finder",
                icon: () => <FolderOpen />,
                attrs: { "data-reveal-finder": "" },
                onSelect: () =>
                  void c
                    .revealInFinder!(pth)
                    .catch((err) => note(formatError(err))),
              });
            }
            list.push({
              label: "Copy project path",
              icon: () => <Copy />,
              attrs: { "data-copy-project-path": "" },
              onSelect: () =>
                void copyTextWithNotice(pth, "Could not copy project path."),
            });
            return list;
          };
          return (
            <ContextMenu
              x={menu().x}
              y={menu().y}
              items={items()}
              invoker={menu().invoker}
              mount={shellEl}
              ariaLabel="Project actions"
              attrs={{ "data-project-context-menu": "" }}
              onClose={() => setProjMenu(null)}
            />
          );
        }}
      </Show>
      <Show when={quitCoordinator.promptOpen()}>
        {(() => {
          const dirtyList = () => getAllDirtyBuffers();
          const details = () => quitCoordinator.persistenceFailureDetails();
          const hasEditorRecoveryFailure = () => {
            const d = details();
            if (!d) return true;
            return (
              d.categories.includes("editorRecovery") ||
              d.categories.includes("editorRecoveryDeletion")
            );
          };
          const nonRecoveryCategories = () => {
            const d = details();
            if (!d) return [] as PersistenceFailureCategory[];
            return d.categories.filter(
              (cat) =>
                cat !== "editorRecovery" && cat !== "editorRecoveryDeletion",
            );
          };
          const formatQuitCategoryList = (
            cats: PersistenceFailureCategory[],
          ): string => {
            const labelOf: Record<PersistenceFailureCategory, string> = {
              editorRecovery: "editor recovery snapshots",
              editorRecoveryDeletion: "discarded editor recovery cleanup",
              promptDrafts: "prompt drafts",
              commentDrafts: "comment drafts",
              interviewDrafts: "interview drafts",
              preferences: "settings",
              store: "workspace state",
            };
            const labels = cats.map((cat) => labelOf[cat]);
            if (labels.length === 0) return "pending changes";
            if (labels.length === 1) return labels[0]!;
            if (labels.length === 2) return `${labels[0]} and ${labels[1]}`;
            return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
          };
          const heading = () =>
            quitCoordinator.persistenceFailure() && !hasEditorRecoveryFailure()
              ? "Could not save before quitting"
              : "Unsaved changes";
          const summary = () => {
            const list = dirtyList();
            if (quitCoordinator.persistenceFailure()) {
              const d = details();
              const otherCats = nonRecoveryCategories();
              if (d && !hasEditorRecoveryFailure()) {
                const failedText = formatQuitCategoryList(otherCats);
                return `Could not save pending ${failedText} before quitting. Retry to save again, or Discard & quit to exit without saving those changes.`;
              }
              const extraClause =
                otherCats.length > 0
                  ? ` Pending ${formatQuitCategoryList(otherCats)} also could not be saved.`
                  : "";
              if (list.length === 0) {
                return otherCats.length > 0
                  ? `Could not save pending ${formatQuitCategoryList(otherCats)} before quitting. Retry to save again, or Discard & quit to exit without saving those changes.`
                  : "Could not persist pending drafts or settings before quitting.";
              }
              if (list.length === 1) {
                return `Could not save a recovery copy of ${list[0].title}.${extraClause} Save it to disk, retry recovery, or discard changes before quitting.`;
              }
              const preview = list
                .slice(0, 3)
                .map((item) => item.title)
                .join(", ");
              const more =
                list.length > 3 ? ` and ${list.length - 3} more` : "";
              return `Could not save recovery copies for ${list.length} files (${preview}${more}).${extraClause} Save them to disk, retry recovery, or discard changes before quitting.`;
            }
            if (list.length === 0) {
              return quitCoordinator.error()
                ? "Some settings or drafts could not be saved."
                : "No unsaved changes remain.";
            }
            if (list.length === 1) {
              return `You have unsaved changes in ${list[0].title}.`;
            }
            const preview = list
              .slice(0, 3)
              .map((item) => item.title)
              .join(", ");
            const more = list.length > 3 ? ` and ${list.length - 3} more` : "";
            return `You have ${list.length} unsaved files: ${preview}${more}.`;
          };
          const showSaveToDisk = () =>
            !quitCoordinator.persistenceFailure() ||
            (hasEditorRecoveryFailure() && dirtyList().length > 0);
          return (
            <Modal
              mount={shellEl}
              backdropClass="overlay"
              dialogClass="modal"
              ariaLabel={heading()}
              initialFocus={() => quitSaveBtnEl}
              onClose={() => quitCoordinator.cancelQuit()}
            >
              <div data-quit-confirm-modal style={{ padding: "18px 20px", "max-width": "440px" }}>
                <h2 style={{ margin: "0 0 8px", "font-size": "calc(15px * var(--pt-font-scale, 1))" }}>
                  {heading()}
                </h2>
                <p class="muted" style={{ margin: "0 0 14px", "line-height": "1.45" }}>
                  {summary()}
                </p>
                <Show when={quitCoordinator.error()}>
                  <p class="error" role="alert" style={{ margin: "0 0 12px" }}>
                    {quitCoordinator.error()}
                  </p>
                </Show>
                <div class="row" style={{ "justify-content": "flex-end", gap: "8px" }}>
                  <button
                    type="button"
                    data-quit-cancel
                    disabled={quitCoordinator.busy()}
                    onClick={() => quitCoordinator.cancelQuit()}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    class="danger"
                    data-quit-discard
                    disabled={quitCoordinator.busy()}
                    onClick={() => void quitCoordinator.discardAndQuit()}
                  >
                    Discard &amp; quit
                  </button>
                  <Show when={quitCoordinator.persistenceFailure()}>
                    <button
                      ref={(el) => {
                        if (!showSaveToDisk()) quitSaveBtnEl = el;
                      }}
                      type="button"
                      class={showSaveToDisk() ? undefined : "primary"}
                      data-quit-retry
                      disabled={quitCoordinator.busy()}
                      onClick={() => void quitCoordinator.retryQuit()}
                    >
                      {showSaveToDisk() ? "Retry" : "Retry & quit"}
                    </button>
                  </Show>
                  <Show when={showSaveToDisk()}>
                    <button
                      ref={quitSaveBtnEl}
                      type="button"
                      class="primary"
                      data-quit-save
                      disabled={quitCoordinator.busy()}
                      onClick={() => void quitCoordinator.saveAllAndQuit()}
                    >
                      {quitCoordinator.busy() ? "Saving…" : "Save all & quit"}
                    </button>
                  </Show>
                </div>
              </div>
            </Modal>
          );
        })()}
      </Show>
      <Show when={quitCoordinator.confirming()}>
        <div
          class="overlay"
          data-quit-confirming-overlay
          aria-busy="true"
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            inset: "0",
            "z-index": "9999",
            "pointer-events": "auto",
            cursor: "wait",
          }}
        />
      </Show>
      <TooltipHost mount={() => shellEl} />
    </div>
    <Show when={updateBlockingInput()}>
      <div
        class="overlay updating-overlay"
        data-updating-overlay
        data-theme={theme()}
        data-variant={resolvedVariant()}
        style={shellStyle() as JSX.CSSProperties}
        aria-busy="true"
        role="status"
        aria-live="polite"
      >
        <div class="updating-overlay-card">
          <LoaderCircle class="spin" />
          <span>Updating Polytome…</span>
        </div>
      </div>
    </Show>
    </>
  );
}
