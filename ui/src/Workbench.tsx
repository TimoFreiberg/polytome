import { flushAutosave } from "./documentBuffers";
import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  onMount,
  untrack,
  type JSX,
} from "solid-js";
import { Portal } from "solid-js/web";
import {
  Ellipsis,
  Layers,
  PanelRight,
  Server,
  Terminal,
  MessageSquare,
  X,
} from "lucide-solid";
import { hasOpenModal } from "./Modal";
import { shortcutTitle, toggleTooltipForElement } from "./Tooltip";
import type {
  ResolvedTranscriptPath,
  SessionWorkbenchState,
  WorkbenchLayout,
  WorkbenchTabState,
} from "./bridge-contract";
import { binding, isImeEvent, pretty, type Action } from "./keys";
import {
  conversation,
  formatNonPolytomeHarness,
  local,
  persist,
  type Client,
  type Pane,
  type Session,
} from "./model";
import {
  clearFileBuffer,
  isHtmlRelPath,
  isTabDirty,
  releaseFileMetadataIfUnused,
  saveFileBuffer,
  seedPaneScroll,
  setFileJumpLine,
  setFileResolution,
  setHtmlSourceMode,
  subscribePaneScroll,
} from "./Documents";
import { setDiffFilterRequest } from "./DiffViewer";
import type { TurnDiffScope } from "./turnDiff";
import {
  RightSidebar,
  closeWorkbenchTabs,
  normalizeWorkbenchState,
  paneKindToTabKind,
  tabKindToPaneKind,
} from "./RightSidebar";
import {
  markTerminalExplicitOpen,
  registerWorkbenchTerminalExitHandler,
} from "./TerminalPane";
export type WorkbenchActions = {
  open: (pane: Pane, opts?: { pin?: boolean }) => void;
  openFile: (
    relPath: string,
    opts?: {
      line?: number;
      pin?: boolean;
      resolution?: ResolvedTranscriptPath | null;
    },
  ) => void;
  openDiff: (opts?: {
    filterPaths?: string[];
    filterBanner?: string;
    workspace?: string | null;
    turnScope?: TurnDiffScope;
    pin?: boolean;
  }) => void;
  pinTab: (tabId: string) => void;
  pinActiveTab: () => void;
  closeTab: (tabId: string) => void;
  closeActiveTab: () => boolean;
  reopenClosedTab: () => boolean;
  focusTerminal: () => boolean;
  action: (a: Action) => void;
};
export type StripActions = WorkbenchActions;

const NARROW_QUERY = "(max-width: 900px)";
const MIN_SIDEBAR_WIDTH = 240;
const MIN_MAIN_WIDTH = 280;
const TERMINAL_PANE: Pane = {
  id: "terminal",
  kind: "terminal",
  title: "Terminal",
};

const FILES_PANE: Pane = {
  id: "files",
  kind: "file",
  title: "Files",
};

const SESSION_INFO_PANE: Pane = {
  id: "session_info",
  kind: "session_info",
  title: "Session Info",
};

import { isActiveJobStatus } from "./jobStatus";
export { isActiveJobStatus };

export function Workbench(p: {
  session: Session;
  client?: Client;
  banner?: JSX.Element;
  register: (api: StripActions) => void;
  renderPane: (
    pane: Pane,
    opts?: { active?: () => boolean },
  ) => JSX.Element;
  onLayoutChange?: (layout: WorkbenchLayout) => void;
  onOpenSearch?: (initialQuery?: string) => void;
  onRecentFile?: (relPath: string) => void;
  onOpenSessionMenu?: (opts: {
    x?: number;
    y?: number;
    anchor?: HTMLElement | null;
    invoker?: HTMLElement | null;
  }) => void;
}) {
  const sessionId = p.session.id;
  const storageKey = "workbench:" + sessionId;
  const initial = normalizeWorkbenchState(local(storageKey, null));

  const scrollTops = new Map<string, number>();
  for (const tab of initial.tabs) {
    scrollTops.set(tab.id, tab.scroll_top);
    if (tab.scroll_top > 0) {
      seedPaneScroll(sessionId, tab.id, tab.scroll_top);
    }
  }

  const initialLayout: WorkbenchLayout =
    initial.layout ?? (initial.open ? "split" : "hidden");
  const [tabs, setTabs] = createSignal<WorkbenchTabState[]>(initial.tabs);
  const [closedTabs, setClosedTabs] = createSignal<WorkbenchTabState[]>(
    initial.closed_tabs ?? [],
  );
  const [pulsedTabId, setPulsedTabId] = createSignal<string | null>(null);
  let pulseTimer: number | undefined;
  onCleanup(() => clearTimeout(pulseTimer));
  const [activeTabId, setActiveTabId] = createSignal<string | null>(
    initial.active_tab_id ?? null,
  );
  const [layout, setLayout] = createSignal<WorkbenchLayout>(initialLayout);
  const [splitWidth, setSplitWidth] = createSignal<number | undefined>(
    initial.split_width,
  );
  const [containerWidth, setContainerWidth] = createSignal<number>(0);
  const [narrow, setNarrow] = createSignal<boolean>(
    typeof window !== "undefined" &&
      (window.innerWidth <= 900 || !!window.matchMedia?.(NARROW_QUERY).matches),
  );
  const [floatingComposer, setFloatingComposer] = createSignal(false);
  const [overviewOpen, setOverviewOpen] = createSignal(false);
  const [draggingResize, setDraggingResize] = createSignal(false);
  const [pendingCloseTab, setPendingCloseTab] =
    createSignal<WorkbenchTabState | null>(null);
  const [closeSaveBusy, setCloseSaveBusy] = createSignal(false);

  let lastOpenLayout: "split" | "full" =
    initialLayout === "full" ? "full" : "split";
  let workbenchEl!: HTMLDivElement;
  let mainEl!: HTMLElement;
  let titleActionsEl: HTMLButtonElement | undefined;
  let scrollPersistTimer: number | undefined;
  let pendingScrollFlush = false;
  let stopResizeDrag: (() => void) | undefined;
  let justOpenedFromHidden: { paneId: string; at: number } | null = null;

  const effectiveLayout = createMemo<WorkbenchLayout>(() => {
    const raw = layout();
    if (raw === "hidden") return "hidden";
    return narrow() ? "full" : raw;
  });
  const isSidebarOpen = () => effectiveLayout() !== "hidden";
  const isFull = () => effectiveLayout() === "full";
  const [measuredSplitWidth, setMeasuredSplitWidth] = createSignal<
    number | null
  >(null);
  const [dragSplitWidth, setDragSplitWidth] = createSignal<number | null>(null);
  const effectiveSplitWidth = createMemo<number | undefined>(() => {
    if (effectiveLayout() !== "split") return undefined;
    const preferred = splitWidth();
    if (preferred === undefined) return undefined;
    const cw = containerWidth();
    if (cw <= 0) return preferred;
    const maxRight = Math.min(
      cw,
      Math.max(MIN_SIDEBAR_WIDTH, cw - MIN_MAIN_WIDTH),
    );
    const minRight = Math.min(MIN_SIDEBAR_WIDTH, maxRight);
    return Math.round(Math.max(minRight, Math.min(maxRight, preferred)));
  });
  const liveSplitAriaValueNow = createMemo<number>(() => {
    const dragW = dragSplitWidth();
    if (dragW !== null) return Math.round(dragW);
    const eff = effectiveSplitWidth();
    if (eff !== undefined) return eff;
    const measured = measuredSplitWidth();
    if (measured !== null && measured > 0) return measured;
    const cw = containerWidth();
    if (cw > 0) {
      const maxRight = Math.min(
        cw,
        Math.max(MIN_SIDEBAR_WIDTH, cw - MIN_MAIN_WIDTH),
      );
      const minRight = Math.min(MIN_SIDEBAR_WIDTH, maxRight);
      return Math.round(Math.max(minRight, Math.min(maxRight, cw * 0.46)));
    }
    return MIN_SIDEBAR_WIDTH;
  });
  createEffect(() => {
    if (effectiveLayout() !== "split") {
      setMeasuredSplitWidth(null);
      return;
    }
    // Re-sync when container width or explicit split width changes.
    containerWidth();
    splitWidth();
    const rs = workbenchEl?.querySelector<HTMLElement>("[data-right-sidebar]");
    if (!rs) return;
    const syncWidth = () => {
      const w = Math.round(rs.getBoundingClientRect().width);
      if (w > 0) setMeasuredSplitWidth(w);
    };
    syncWidth();
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        syncWidth();
      });
      ro.observe(rs);
    }
    onCleanup(() => {
      ro?.disconnect();
    });
  });

  const [reloadOpen, setReloadOpen] = createSignal(false);
  const [reloadPos, setReloadPos] = createSignal<{ top: number; left: number }>(
    { top: 48, left: 16 },
  );
  let reloadBtnEl: HTMLButtonElement | undefined;
  let reloadPopoverEl: HTMLDivElement | undefined;
  let reloadCloseEl: HTMLButtonElement | undefined;
  let reloadRetryEl: HTMLButtonElement | undefined;

  function positionReloadPopover() {
    if (!reloadBtnEl) return;
    const rect = reloadBtnEl.getBoundingClientRect();
    const popWidth = 320;
    const margin = 12;
    const left = Math.max(
      margin,
      Math.min(rect.left, window.innerWidth - popWidth - margin),
    );
    const top = Math.min(rect.bottom + 6, Math.max(margin, window.innerHeight - 160));
    setReloadPos({ top, left });
  }

  createEffect(() => {
    if (!p.session.reloadStatus) {
      setReloadOpen(false);
    }
  });

  createEffect(() => {
    if (!reloadOpen()) return;
    positionReloadPopover();
    const rafId = requestAnimationFrame(() => {
      if (!reloadOpen()) return;
      const target =
        reloadRetryEl && reloadRetryEl.isConnected
          ? reloadRetryEl
          : reloadCloseEl && reloadCloseEl.isConnected
            ? reloadCloseEl
            : reloadPopoverEl?.querySelector<HTMLElement>(
                "[data-reload-retry], .wb-reload-close",
              );
      target?.focus();
    });
    const onResize = () => positionReloadPopover();
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (
        !target ||
        reloadPopoverEl?.contains(target) ||
        reloadBtnEl?.contains(target)
      ) {
        return;
      }
      setReloadOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setReloadOpen(false);
        reloadBtnEl?.focus();
      }
    };
    window.addEventListener("resize", onResize);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      cancelAnimationFrame(rafId);
      reloadRetryEl = undefined;
      reloadCloseEl = undefined;
      window.removeEventListener("resize", onResize);
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
    });
  });

  const availablePanes = createMemo(() => p.session.attachments);
  const hasActiveOverviewJobs = createMemo(() =>
    availablePanes().some(
      (pane) =>
        (pane.kind === "agent" || pane.kind === "job") &&
        isActiveJobStatus(pane.status),
    ),
  );
  const overviewAttention = createMemo(
    () => !overviewOpen() && hasActiveOverviewJobs(),
  );

  const onOverviewStateEvent = (ev: Event) => {
    const detail = (
      ev as CustomEvent<{ session_key?: string; open?: boolean }>
    ).detail;
    if (detail?.session_key && detail.session_key !== sessionId) return;
    setOverviewOpen(!!detail?.open);
  };
  window.addEventListener("pt-session-overview-state", onOverviewStateEvent);
  onCleanup(() => {
    window.removeEventListener(
      "pt-session-overview-state",
      onOverviewStateEvent,
    );
  });

  function buildSnapshot(): SessionWorkbenchState {
    const currentTabs = tabs().map((t) => ({
      ...t,
      scroll_top: scrollTops.get(t.id) ?? t.scroll_top ?? 0,
    }));
    const curActive = activeTabId();
    const validActive =
      curActive && currentTabs.some((t) => t.id === curActive)
        ? curActive
        : (currentTabs[0]?.id ?? null);
    const curLayout = layout();
    const width = splitWidth();
    const curClosed = closedTabs();
    return {
      open: curLayout !== "hidden",
      layout: curLayout,
      ...(width ? { split_width: width } : {}),
      active_tab_id: validActive,
      tabs: currentTabs,
      ...(curClosed.length > 0 ? { closed_tabs: curClosed } : {}),
    };
  }

  function flushPersistNow() {
    clearTimeout(scrollPersistTimer);
    scrollPersistTimer = undefined;
    pendingScrollFlush = false;
    const snap = buildSnapshot();
    persist(storageKey, snap);
    void p.client?.putStore?.("workbench_tabs", sessionId, snap).catch(() => {});
  }

  function scheduleScrollPersist() {
    const snap = buildSnapshot();
    persist(storageKey, snap);
    pendingScrollFlush = true;
    clearTimeout(scrollPersistTimer);
    scrollPersistTimer = window.setTimeout(() => {
      scrollPersistTimer = undefined;
      pendingScrollFlush = false;
      const latest = buildSnapshot();
      persist(storageKey, latest);
      void p.client
        ?.putStore?.("workbench_tabs", sessionId, latest)
        .catch(() => {});
    }, 120);
  }

  const unregisterTerminalExit = registerWorkbenchTerminalExitHandler(
    sessionId,
    () => forceCloseTab(TERMINAL_PANE.id),
  );
  onCleanup(unregisterTerminalExit);

  createEffect(() => {
    p.onLayoutChange?.(effectiveLayout());
  });

  createEffect(() => {
    if (effectiveLayout() !== "full") {
      setFloatingComposer(false);
    }
  });

  createEffect(() => {
    if (!isFull() || !floatingComposer()) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target || mainEl?.contains(target)) return;
      if (
        target instanceof Element &&
        target.closest(
          '.foot-pop, .context-menu, .overlay, [data-modal], [role="dialog"], [role="menu"], [role="listbox"], [data-floating-composer-toggle]',
        )
      ) {
        return;
      }
      setFloatingComposer(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || hasOpenModal()) return;
      if (
        document.querySelector(
          ".pin, .foot-pop, .diff-comment-form, .context-menu",
        )
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setFloatingComposer(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown);
    onCleanup(() => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown);
    });
  });

  function resolvePane(tab: WorkbenchTabState): Pane {
    const live = availablePanes().find((x) => x.id === tab.id);
    if (live) return live;
    return {
      id: tab.id,
      kind: tabKindToPaneKind(tab.kind),
      title: tab.title,
    };
  }

  function applyLayout(next: WorkbenchLayout) {
    if (next !== "hidden") lastOpenLayout = next;
    setLayout(next);
    if (next !== "full") setFloatingComposer(false);
    flushPersistNow();
  }

  function openPane(pane: Pane, opts?: { pin?: boolean }) {
    if (pane.id === "chat" || pane.kind === "conversation") {
      if (isFull()) {
        setFloatingComposer(true);
      }
      focusChatComposer();
      return;
    }
    const pin =
      !!opts?.pin ||
      pane.id === "files" ||
      pane.kind === "terminal" ||
      pane.kind === "session_info";
    if (pane.id === TERMINAL_PANE.id || pane.kind === "terminal") {
      markTerminalExplicitOpen(sessionId);
    }
    const cur = tabs();
    const existing = cur.find((t) => t.id === pane.id);
    if (!existing) {
      const nextTab: WorkbenchTabState = {
        id: pane.id,
        kind: paneKindToTabKind(pane.kind),
        title: pane.title,
        scroll_top: scrollTops.get(pane.id) ?? 0,
        ...(pin ? {} : { preview: true }),
      };
      if (!pin) {
        const previewIdx = cur.findIndex(
          (t) => t.preview && !isTabDirty(sessionId, t.id),
        );
        const promoted = cur.map((t) => {
          if (t.preview && isTabDirty(sessionId, t.id)) {
            const { preview: _, ...rest } = t;
            return rest;
          }
          return t;
        });
        if (previewIdx >= 0) {
          const replacedId = promoted[previewIdx]?.id;
          setTabs(promoted.map((t, i) => (i === previewIdx ? nextTab : t)));
          if (replacedId && replacedId.startsWith("fs:")) {
            releaseFileMetadataIfUnused(sessionId, replacedId);
          }
        } else {
          setTabs([...promoted, nextTab]);
        }
      } else {
        setTabs([...cur, nextTab]);
      }
    } else if (
      (pane.title && existing.title !== pane.title) ||
      existing.kind !== paneKindToTabKind(pane.kind) ||
      (pin && existing.preview)
    ) {
      const nextKind = paneKindToTabKind(pane.kind);
      setTabs(
        cur.map((t) => {
          if (t.id !== pane.id) return t;
          const { preview: _, ...rest } = t;
          return {
            ...rest,
            kind: nextKind,
            title: pane.title || t.title,
            ...(!pin && t.preview ? { preview: true } : {}),
          };
        }),
      );
    }
    if (closedTabs().some((t) => t.id === pane.id)) {
      setClosedTabs(closedTabs().filter((t) => t.id !== pane.id));
    }
    const wasHidden = layout() === "hidden";
    const prevActive = activeTabId();
    setLauncherOpen(false);
    setActiveTabId(pane.id);
    if (wasHidden) {
      lastOpenLayout = "split";
      setLayout("split");
    }
    if (!pin && (wasHidden || (prevActive === "files" && pane.id !== "files"))) {
      justOpenedFromHidden = { paneId: pane.id, at: performance.now() };
    }
    setFloatingComposer(false);
    flushPersistNow();
  }

  function openFile(
    relPath: string,
    opts?: {
      line?: number;
      pin?: boolean;
      resolution?: ResolvedTranscriptPath | null;
    },
  ) {
    if (!relPath) return;
    const isAbsolute = relPath.startsWith("/");
    const collapsed = relPath.replace(/\/{2,}/g, "/");
    const clean = isAbsolute
      ? collapsed
      : collapsed.replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
    if (!clean || clean === "/") return;
    const id = `fs:${clean}`;
    const title = clean.split("/").at(-1) || clean;
    setFileResolution(sessionId, id, opts?.resolution ?? null);
    if (opts?.line && opts.line > 0) {
      setFileJumpLine(sessionId, id, opts.line);
    }
    const isMissing = !!opts?.resolution && !opts.resolution.best;
    const isHtml = isHtmlRelPath(clean);
    const openAsArtifact =
      isHtml && !isMissing && !opts?.line && !sessionId.startsWith("new:");
    if (isHtml) {
      setHtmlSourceMode(sessionId, id, !openAsArtifact);
    }
    openPane(
      { id, kind: openAsArtifact ? "artifact" : "file", title },
      { pin: opts?.pin },
    );
    p.onRecentFile?.(clean);
  }

  function openDiff(opts?: {
    filterPaths?: string[];
    filterBanner?: string;
    workspace?: string | null;
    turnScope?: TurnDiffScope;
    pin?: boolean;
  }) {
    if (opts?.filterPaths && opts.filterPaths.length > 0) {
      setDiffFilterRequest(sessionId, {
        paths: opts.filterPaths,
        banner: opts.filterBanner ?? "Working copy · may include other edits",
        workspace: opts.workspace ?? null,
        turnScope: opts.turnScope,
      });
    }
    openPane(
      { id: "jj", kind: "diff", title: "Diff" },
      { pin: opts?.pin },
    );
  }

  function pinTab(tabId: string) {
    const cur = tabs();
    const target = cur.find((t) => t.id === tabId);
    if (!target || !target.preview) return;
    setTabs(
      cur.map((t) => {
        if (t.id !== tabId) return t;
        const { preview: _, ...pinned } = t;
        return pinned;
      }),
    );
    flushPersistNow();
  }

  function pinActiveTab() {
    const id = activeTabId();
    if (id) pinTab(id);
  }

  function selectTab(tabId: string) {
    if (!tabs().some((t) => t.id === tabId)) return;
    setLauncherOpen(false);
    setActiveTabId(tabId);
    if (tabId.startsWith("fs:")) {
      p.onRecentFile?.(tabId.slice(3));
    }
    if (layout() === "hidden") {
      lastOpenLayout = "split";
      setLayout("split");
    }
    flushPersistNow();
  }

  type CloseTabOptions = {
    initiator?: Element | null;
    activeBeforeClose?: Element | null;
  };

  function applyCloseTabs(
    targetIds: string[],
    preferredActiveId?: string,
    opts?: CloseTabOptions,
  ): boolean {
    const activeBeforeClose =
      opts?.activeBeforeClose &&
      opts.activeBeforeClose !== document.body &&
      opts.activeBeforeClose !== document.documentElement
        ? opts.activeBeforeClose
        : document.activeElement;
    const ownershipEl =
      activeBeforeClose &&
      activeBeforeClose !== document.body &&
      activeBeforeClose !== document.documentElement
        ? activeBeforeClose
        : (opts?.initiator ?? activeBeforeClose);
    const closingTerminalIds = new Set(
      targetIds.filter(
        (id) =>
          id === TERMINAL_PANE.id ||
          tabs().some((t) => t.id === id && t.kind === "terminal"),
      ),
    );
    const activePaneEl =
      ownershipEl instanceof Element
        ? ownershipEl.closest<HTMLElement>("[data-pane]")
        : null;
    const activePaneId = activePaneEl?.dataset.pane;
    const activeTabControlId =
      ownershipEl instanceof Element
        ? (ownershipEl.closest<HTMLElement>("[data-tab-close]")?.dataset
            .tabClose ??
          ownershipEl.closest<HTMLElement>("[data-tab-id]")?.dataset
            .tabId)
        : undefined;
    const focusWasInClosedTerminal = Boolean(
      (activePaneId &&
        closingTerminalIds.has(activePaneId) &&
        (activePaneEl?.dataset.tabPane === "terminal" ||
          activePaneId === TERMINAL_PANE.id ||
          (ownershipEl instanceof Element &&
            Boolean(ownershipEl.closest("[data-terminal-pane]"))))) ||
        (activeTabControlId && closingTerminalIds.has(activeTabControlId)),
    );
    const focusWasInSidebar = Boolean(
      ownershipEl instanceof Node &&
        workbenchEl
          ?.querySelector("[data-right-sidebar]")
          ?.contains(ownershipEl),
    );
    const next = closeWorkbenchTabs({
      tabs: tabs(),
      closedTabs: closedTabs(),
      activeTabId: activeTabId(),
      layout: layout(),
      targetIds,
      preferredActiveId,
      getScrollTop: (tab) => scrollTops.get(tab.id) ?? tab.scroll_top ?? 0,
    });
    if (!next.changed) return false;
    setClosedTabs(next.closedTabs);
    setTabs(next.tabs);
    setActiveTabId(next.activeTabId);
    setLayout(next.layout);
    for (const closedId of next.closedIds) {
      if (closedId.startsWith("fs:")) {
        releaseFileMetadataIfUnused(sessionId, closedId);
      }
    }
    if (next.tabs.length === 0) {
      setFloatingComposer(false);
    }
    const closedSet = new Set(next.closedIds);
    if (pendingCloseTab() && closedSet.has(pendingCloseTab()!.id)) {
      setPendingCloseTab(null);
    }
    flushPersistNow();
    const sidebarClosed = next.tabs.length === 0 || next.layout === "hidden";
    const activeAfterClose = document.activeElement;
    const focusDroppedToBody =
      !activeAfterClose ||
      activeAfterClose === document.body ||
      activeAfterClose === document.documentElement ||
      !activeAfterClose.isConnected;
    if (
      (sidebarClosed &&
        (focusWasInSidebar || focusWasInClosedTerminal || focusDroppedToBody)) ||
      focusWasInClosedTerminal
    ) {
      focusChatComposer({ onlyIfFocusLost: true });
    }
    return true;
  }

  function forceCloseTab(tabId: string, opts?: CloseTabOptions) {
    applyCloseTabs([tabId], undefined, opts);
  }

  let pendingCloseQueue: string[] = [];

  function cancelPendingClose() {
    pendingCloseQueue = [];
    setPendingCloseTab(null);
  }

  function advancePendingCloseQueue() {
    while (pendingCloseQueue.length > 0) {
      const nextId = pendingCloseQueue.shift()!;
      const nextTab = tabs().find((t) => t.id === nextId);
      if (!nextTab) continue;
      if (!isTabDirty(sessionId, nextId)) {
        clearFileBuffer(sessionId, nextId);
        forceCloseTab(nextId);
        continue;
      }
      setActiveTabId(nextTab.id);
      setPendingCloseTab(nextTab);
      flushPersistNow();
      return;
    }
  }

  async function closeTab(tabId: string, opts?: CloseTabOptions) {
    const pending = flushAutosave(sessionId, tabId);
    if (pending) await pending;
    const closing = tabs().find((t) => t.id === tabId);
    if (!closing) return;
    if (isTabDirty(sessionId, tabId)) {
      pendingCloseQueue = [];
      setPendingCloseTab(closing);
      return;
    }
    pendingCloseQueue = pendingCloseQueue.filter((id) => id !== tabId);
    if (pendingCloseTab()?.id === tabId) setPendingCloseTab(null);
    clearFileBuffer(sessionId, tabId);
    forceCloseTab(tabId, opts);
  }

  function closeActiveTab(): boolean {
    if (!isSidebarOpen()) return false;
    if (launcherOpen() && tabs().length > 0) {
      setLauncherOpen(false);
      return true;
    }
    const id = activeTabId();
    if (!id || !tabs().some((t) => t.id === id)) return false;
    closeTab(id);
    return true;
  }

  async function closeTabsBulk(targetIds: string[], preferredActiveId?: string) {
    const pending = targetIds.map((id) => flushAutosave(sessionId, id)).filter(Boolean);
    if (pending.length) await Promise.all(pending);
    if (targetIds.length === 0) return;
    const targetSet = new Set(targetIds);
    const cur = tabs();
    const cleanIds: string[] = [];
    const dirtyTabs: WorkbenchTabState[] = [];

    for (const tab of cur) {
      if (!targetSet.has(tab.id)) continue;
      if (isTabDirty(sessionId, tab.id)) {
        dirtyTabs.push(tab);
        continue;
      }
      cleanIds.push(tab.id);
      clearFileBuffer(sessionId, tab.id);
    }

    if (cleanIds.length > 0) {
      applyCloseTabs(cleanIds, preferredActiveId);
    }

    if (dirtyTabs.length > 0) {
      pendingCloseQueue = dirtyTabs.slice(1).map((t) => t.id);
      setActiveTabId(dirtyTabs[0].id);
      setPendingCloseTab(dirtyTabs[0]);
      flushPersistNow();
    } else {
      pendingCloseQueue = [];
    }
  }

  function closeOtherTabs(keepTabId: string) {
    const targetIds = tabs()
      .filter((t) => t.id !== keepTabId)
      .map((t) => t.id);
    closeTabsBulk(targetIds, keepTabId);
  }

  function closeTabsToRight(tabId: string) {
    const cur = tabs();
    const idx = cur.findIndex((t) => t.id === tabId);
    if (idx < 0 || idx >= cur.length - 1) return;
    const targetIds = cur.slice(idx + 1).map((t) => t.id);
    closeTabsBulk(targetIds, tabId);
  }

  function reorderTab(fromId: string, toIndex: number) {
    const cur = tabs();
    const fromIdx = cur.findIndex((t) => t.id === fromId);
    if (fromIdx < 0) return;
    const clamped = Math.max(0, Math.min(cur.length - 1, toIndex));
    if (fromIdx === clamped) return;
    const next = [...cur];
    const [moved] = next.splice(fromIdx, 1);
    next.splice(clamped, 0, moved);
    setTabs(next);
    flushPersistNow();
  }

  async function confirmSaveClose(tabId: string) {
    if (closeSaveBusy()) return;
    setCloseSaveBusy(true);
    try {
      const outcome = await saveFileBuffer(sessionId, tabId);
      if (pendingCloseTab()?.id === tabId) setPendingCloseTab(null);
      if (!tabs().some((t) => t.id === tabId)) {
        advancePendingCloseQueue();
        return;
      }
      if (outcome === "saved" && !isTabDirty(sessionId, tabId)) {
        forceCloseTab(tabId);
        advancePendingCloseQueue();
      } else {
        pendingCloseQueue = [];
        selectTab(tabId);
      }
    } finally {
      setCloseSaveBusy(false);
    }
  }

  function confirmDiscardClose(tabId: string) {
    clearFileBuffer(sessionId, tabId);
    setPendingCloseTab(null);
    forceCloseTab(tabId);
    advancePendingCloseQueue();
  }

  function isClosedTabAvailable(entry: WorkbenchTabState): boolean {
    if (
      entry.kind === "file" ||
      entry.kind === "terminal" ||
      entry.kind === "diff" ||
      entry.kind === "session_info"
    ) {
      return true;
    }
    if (entry.kind === "artifact" && entry.id.startsWith("fs:")) {
      return true;
    }
    const panes = availablePanes();
    if (panes.length === 0) return true;
    return panes.some((pane) => pane.id === entry.id);
  }

  function reopenClosedTab(): boolean {
    const stack = [...closedTabs()];
    let entry: WorkbenchTabState | undefined;
    while (stack.length > 0) {
      const candidate = stack.pop()!;
      if (
        !tabs().some((t) => t.id === candidate.id) &&
        isClosedTabAvailable(candidate)
      ) {
        entry = candidate;
        break;
      }
    }
    if (!entry) {
      if (stack.length !== closedTabs().length) {
        setClosedTabs(stack);
        flushPersistNow();
      }
      return false;
    }
    setClosedTabs(stack);
    const restored: WorkbenchTabState = {
      id: entry.id,
      kind: entry.kind,
      title: entry.title,
      scroll_top: scrollTops.get(entry.id) ?? entry.scroll_top ?? 0,
    };
    if (restored.id === TERMINAL_PANE.id || restored.kind === "terminal") {
      markTerminalExplicitOpen(sessionId);
    }
    if (restored.scroll_top > 0) {
      scrollTops.set(restored.id, restored.scroll_top);
      seedPaneScroll(sessionId, restored.id, restored.scroll_top);
    }
    const curTabs = tabs();
    const insertAt =
      entry.closed_index !== undefined &&
      Number.isInteger(entry.closed_index) &&
      entry.closed_index >= 0
        ? Math.min(entry.closed_index, curTabs.length)
        : curTabs.length;
    const nextTabs = [...curTabs];
    nextTabs.splice(insertAt, 0, restored);
    setTabs(nextTabs);
    setLauncherOpen(false);
    setActiveTabId(restored.id);
    clearTimeout(pulseTimer);
    setPulsedTabId(restored.id);
    pulseTimer = window.setTimeout(() => {
      setPulsedTabId((cur) => (cur === restored.id ? null : cur));
    }, 700);
    if (restored.id.startsWith("fs:")) {
      p.onRecentFile?.(restored.id.slice(3));
    }
    if (layout() === "hidden") {
      lastOpenLayout = "split";
      setLayout("split");
    }
    setFloatingComposer(false);
    flushPersistNow();
    return true;
  }

  function toggleOverview() {
    window.dispatchEvent(
      new CustomEvent("pt-session-overview", {
        detail: { session_key: sessionId, toggle: true },
      }),
    );
  }

  function toggleTerminal() {
    if (isSidebarOpen() && activeTabId() === TERMINAL_PANE.id) {
      if (!narrow()) {
        lastOpenLayout = layout() === "full" ? "full" : "split";
      }
      applyLayout("hidden");
      focusChatComposer();
      return;
    }
    openPane(TERMINAL_PANE, { pin: true });
  }

  function focusTerminal(): boolean {
    const existing = tabs().find(
      (t) => t.id === TERMINAL_PANE.id || t.kind === "terminal",
    );
    if (!existing) return false;
    setLauncherOpen(false);
    setOverviewOpen(false);
    setActiveTabId(existing.id);
    if (effectiveLayout() === "hidden") {
      const target: WorkbenchLayout = narrow() ? "split" : lastOpenLayout;
      lastOpenLayout = target;
      applyLayout(target);
    }
    return true;
  }

  const [launcherOpen, setLauncherOpen] = createSignal(false);

  function openLauncher() {
    if (!isSidebarOpen()) {
      const target: WorkbenchLayout = narrow() ? "split" : lastOpenLayout;
      lastOpenLayout = target;
      applyLayout(target);
    }
    setLauncherOpen(true);
  }

  function toggleSidebar() {
    if (effectiveLayout() !== "hidden") {
      if (!narrow()) {
        lastOpenLayout = layout() === "full" ? "full" : "split";
      }
      setLauncherOpen(false);
      applyLayout("hidden");
    } else {
      applyLayout(narrow() ? "split" : lastOpenLayout);
    }
  }

  function toggleZoom() {
    if (effectiveLayout() === "full") {
      applyLayout(narrow() ? "hidden" : "split");
    } else {
      applyLayout("full");
    }
  }

  function startResize(e: PointerEvent) {
    if (e.button !== 0 || effectiveLayout() !== "split" || !workbenchEl) return;
    const sidebarEl = workbenchEl.querySelector<HTMLElement>(
      "[data-right-sidebar]",
    );
    if (!sidebarEl) return;
    stopResizeDrag?.();
    const resizerEl = e.currentTarget as HTMLElement | null;
    const pointerId = e.pointerId;
    try {
      resizerEl?.setPointerCapture(pointerId);
    } catch {
      // Synthetic or non-capturable pointer events may throw.
    }

    const containerWidthNow = workbenchEl.clientWidth;
    const startRightWidth = sidebarEl.getBoundingClientRect().width;
    const startX = e.clientX;
    const maxRight = Math.max(
      MIN_SIDEBAR_WIDTH,
      containerWidthNow - MIN_MAIN_WIDTH,
    );

    let pendingWidth: number | null = null;
    let committedWidth = Math.round(startRightWidth);
    let rafId = 0;

    workbenchEl.dataset.resizing = "true";
    workbenchEl.dataset.hasSplitWidth = "true";
    workbenchEl.style.setProperty(
      "--right-sidebar-width",
      `${committedWidth}px`,
    );
    setDragSplitWidth(committedWidth);
    setDraggingResize(true);

    const applyWidth = (width: number) => {
      workbenchEl.style.setProperty("--right-sidebar-width", `${width}px`);
      committedWidth = width;
      setDragSplitWidth(width);
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.isTrusted && ev.buttons === 0) {
        finish();
        return;
      }
      const delta = startX - ev.clientX;
      pendingWidth = Math.round(
        Math.max(
          MIN_SIDEBAR_WIDTH,
          Math.min(maxRight, startRightWidth + delta),
        ),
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
      delete workbenchEl.dataset.resizing;
      stopResizeDrag = undefined;
      setDragSplitWidth(null);
      if (draggingResize()) {
        setSplitWidth(committedWidth);
        setDraggingResize(false);
        flushPersistNow();
        window.dispatchEvent(new CustomEvent("pt-resize-end"));
      }
    };
    stopResizeDrag = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
    resizerEl?.addEventListener("lostpointercapture", finish);
    e.preventDefault();
  }

  function onResizeKeyDown(e: KeyboardEvent) {
    if (effectiveLayout() !== "split" || !workbenchEl) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    e.stopPropagation();
    const sidebarEl = workbenchEl.querySelector<HTMLElement>(
      "[data-right-sidebar]",
    );
    const cw = workbenchEl.clientWidth || containerWidth();
    const maxRight = Math.max(MIN_SIDEBAR_WIDTH, cw - MIN_MAIN_WIDTH);
    const minRight = Math.min(MIN_SIDEBAR_WIDTH, maxRight);
    const currentWidth =
      effectiveSplitWidth() ??
      Math.round(
        sidebarEl?.getBoundingClientRect().width ?? cw * 0.46,
      );
    const step = e.shiftKey ? 48 : 20;
    const delta = e.key === "ArrowLeft" ? step : -step;
    const nextWidth = Math.round(
      Math.max(minRight, Math.min(maxRight, currentWidth + delta)),
    );
    setSplitWidth(nextWidth);
    workbenchEl.dataset.hasSplitWidth = "true";
    workbenchEl.style.setProperty("--right-sidebar-width", `${nextWidth}px`);
    flushPersistNow();
    window.dispatchEvent(new CustomEvent("pt-resize-end"));
  }

  function cycleTab(delta: 1 | -1) {
    const list = tabs();
    if (list.length === 0) return;
    setLauncherOpen(false);
    if (!isSidebarOpen()) {
      const target: WorkbenchLayout = narrow() ? "full" : lastOpenLayout;
      lastOpenLayout = target;
      setLayout(target);
      if (!activeTabId()) setActiveTabId(list[0].id);
      flushPersistNow();
      return;
    }
    const idx = list.findIndex((t) => t.id === activeTabId());
    const nextIdx =
      idx < 0 ? 0 : (idx + delta + list.length) % list.length;
    setActiveTabId(list[nextIdx].id);
    flushPersistNow();
  }

  function focusChatComposer(opts?: { onlyIfFocusLost?: boolean }) {
    requestAnimationFrame(() => {
      if (opts?.onlyIfFocusLost) {
        const active = document.activeElement;
        const focusLost =
          !active ||
          active === document.body ||
          active === document.documentElement ||
          !active.isConnected;
        if (!focusLost) return;
      }
      const comp = mainEl?.querySelector<HTMLElement>(
        "[data-composer], [data-composer-input], .compose-input",
      );
      if (!comp) return;
      comp.focus();
      const sel = getSelection();
      if (sel && (!sel.rangeCount || !comp.contains(sel.anchorNode))) {
        const r = document.createRange();
        r.selectNodeContents(comp);
        r.collapse(false);
        sel.removeAllRanges();
        sel.addRange(r);
      }
    });
  }

  function focusSidebarTarget(selector: string, fallbackSelector?: string) {
    const tryFocus = () => {
      const sidebar =
        workbenchEl?.querySelector<HTMLElement>("[data-right-sidebar]");
      if (!sidebar) return false;
      const target =
        sidebar.querySelector<HTMLElement>(selector) ??
        (fallbackSelector
          ? sidebar.querySelector<HTMLElement>(fallbackSelector)
          : null);
      if (!target) return false;
      target.focus({ preventScroll: true });
      return document.activeElement === target;
    };
    requestAnimationFrame(() => {
      if (!tryFocus()) {
        requestAnimationFrame(() => {
          tryFocus();
        });
      }
    });
  }

  onMount(() => {
    const syncContainerWidth = () => {
      if (workbenchEl) setContainerWidth(workbenchEl.clientWidth);
    };
    const syncNarrow = () => {
      setNarrow(
        window.innerWidth <= 900 || !!window.matchMedia?.(NARROW_QUERY).matches,
      );
      syncContainerWidth();
    };
    syncContainerWidth();
    let workbenchRo: ResizeObserver | undefined;
    if (workbenchEl && typeof ResizeObserver !== "undefined") {
      workbenchRo = new ResizeObserver((entries) => {
        if (workbenchEl.closest('[data-resizing="true"]')) return;
        const w = entries[0]?.contentRect.width ?? workbenchEl.clientWidth;
        setContainerWidth(Math.round(w));
      });
      workbenchRo.observe(workbenchEl);
    }
    const mq = window.matchMedia?.(NARROW_QUERY);
    mq?.addEventListener?.("change", syncNarrow);
    window.addEventListener("resize", syncNarrow);
    const unsubScroll = subscribePaneScroll((sKey, paneId, top) => {
      if (sKey !== sessionId) return;
      if (!tabs().some((t) => t.id === paneId)) return;
      const rounded = Math.max(0, Math.round(top));
      if (scrollTops.get(paneId) === rounded) return;
      scrollTops.set(paneId, rounded);
      scheduleScrollPersist();
    });
    const onPageHide = () => {
      if (pendingScrollFlush) flushPersistNow();
    };
    const onPinTabEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ session_key?: string; pane_id?: string }>
      ).detail;
      if (!detail?.pane_id) return;
      if (detail.session_key && detail.session_key !== sessionId) return;
      pinTab(detail.pane_id);
    };
    const onOpenFileEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{
          session_key?: string;
          rel_path?: string;
          line?: number;
          pin?: boolean;
          resolution?: ResolvedTranscriptPath | null;
        }>
      ).detail;
      if (!detail?.rel_path) return;
      if (detail.session_key && detail.session_key !== sessionId) return;
      openFile(detail.rel_path, {
        line: detail.line,
        pin: detail.pin,
        resolution: detail.resolution ?? null,
      });
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.defaultPrevented || isImeEvent(ev) || hasOpenModal()) return;
      if (ev.key === "Escape" && pendingCloseTab() && !closeSaveBusy()) {
        ev.preventDefault();
        ev.stopPropagation();
        cancelPendingClose();
      }
    };
    const onResizeEnd = () => {
      syncContainerWidth();
    };
    window.addEventListener("pt-resize-end", onResizeEnd);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pt-pin-tab", onPinTabEvent);
    window.addEventListener("pt-open-file", onOpenFileEvent);
    window.addEventListener("keydown", onKeyDown, true);
    p.register({
      open: (pane, opts) => openPane(pane, opts),
      openFile,
      openDiff,
      pinTab,
      pinActiveTab,
      closeTab,
      closeActiveTab,
      reopenClosedTab,
      focusTerminal,
      action: (a: Action) => {
        if (a === "toggleDrawer") toggleSidebar();
        else if (a === "newTab") openLauncher();
        else if (a === "toggleTerminal") toggleTerminal();
        else if (a === "openFiles") {
          openPane(FILES_PANE, { pin: true });
          focusSidebarTarget(
            "[data-files-pane] [data-ft-filter]",
            "[data-files-pane] [data-file-tree]",
          );
        } else if (a === "openReview") {
          openDiff({ pin: true });
          focusSidebarTarget("[data-diff-viewer]");
        } else if (a === "mcpMenu") {
          openPane(SESSION_INFO_PANE, { pin: true });
          focusSidebarTarget("[data-session-info-pane]");
        }
        else if (a === "overview") toggleOverview();
        else if (a === "zoom") toggleZoom();
        else if (a === "nextPane") cycleTab(1);
        else if (a === "prevPane") cycleTab(-1);
        else if (a === "composer") {
          if (isFull()) {
            const next = !floatingComposer();
            setFloatingComposer(next);
            if (next) focusChatComposer();
          } else {
            focusChatComposer();
          }
        }
      },
    });
    onCleanup(() => {
      workbenchRo?.disconnect();
      mq?.removeEventListener?.("change", syncNarrow);
      window.removeEventListener("resize", syncNarrow);
      stopResizeDrag?.();
      unsubScroll();
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pt-pin-tab", onPinTabEvent);
      window.removeEventListener("pt-open-file", onOpenFileEvent);
      window.removeEventListener("pt-resize-end", onResizeEnd);
      window.removeEventListener("keydown", onKeyDown, true);
      if (pendingScrollFlush) {
        flushPersistNow();
      } else {
        clearTimeout(scrollPersistTimer);
      }
    });
  });

  return (
    <div
      class="workbench"
      classList={{ resizing: draggingResize() }}
      ref={workbenchEl}
      data-workbench
      data-workbench-layout={effectiveLayout()}
      data-sidebar-open={isSidebarOpen() ? "true" : "false"}
      data-has-split-width={
        effectiveLayout() === "split" && effectiveSplitWidth()
          ? "true"
          : undefined
      }
      style={
        effectiveLayout() === "split" && effectiveSplitWidth()
          ? ({
              "--right-sidebar-width": `${effectiveSplitWidth()}px`,
            } as JSX.CSSProperties)
          : undefined
      }
      onMouseDown={(e) => {
        if (
          e.detail >= 2 &&
          justOpenedFromHidden &&
          performance.now() - justOpenedFromHidden.at < 600
        ) {
          const targetId = justOpenedFromHidden.paneId;
          justOpenedFromHidden = null;
          e.preventDefault();
          pinTab(targetId);
        }
      }}
      onClick={(e) => {
        if (
          e.detail >= 2 &&
          justOpenedFromHidden &&
          performance.now() - justOpenedFromHidden.at < 600
        ) {
          const targetId = justOpenedFromHidden.paneId;
          justOpenedFromHidden = null;
          e.preventDefault();
          pinTab(targetId);
        }
      }}
      onDblClick={(e) => {
        if (
          justOpenedFromHidden &&
          performance.now() - justOpenedFromHidden.at < 600
        ) {
          const targetId = justOpenedFromHidden.paneId;
          justOpenedFromHidden = null;
          e.preventDefault();
          pinTab(targetId);
        }
      }}
    >
      <section
        class="workbench-main pane"
        data-pane="chat"
        data-floating-composer={
          isFull() && floatingComposer() ? "true" : undefined
        }
        classList={{ floating: isFull() && floatingComposer() }}
        hidden={isFull() && !floatingComposer()}
        ref={mainEl}
      >
        <Show when={isFull() && floatingComposer()}>
          <div class="floating-head">
            <MessageSquare />
            <strong class="truncate">{p.session.title}</strong>
            <Show when={p.session.waiting}>
              <span
                class="float-waiting-badge"
                data-floating-waiting-badge
              >
                <span class="float-waiting-dot" aria-hidden="true" />
                <span>Waiting for input</span>
              </span>
            </Show>
            <span class="fill" />
            <button
              type="button"
              data-floating-composer-close
              title="Dismiss floating composer"
              aria-label="Dismiss floating composer"
              onClick={() => setFloatingComposer(false)}
            >
              <X />
            </button>
          </div>
        </Show>
        <div class="bar workbench-bar" data-tauri-drag-region>
          <div
            class="wb-bar-head"
            onContextMenu={(e) => {
              if (!p.onOpenSessionMenu) return;
              e.preventDefault();
              p.onOpenSessionMenu({
                x: e.clientX,
                y: e.clientY,
                invoker: titleActionsEl ?? (e.currentTarget as HTMLElement),
              });
            }}
          >
            <div class="wb-bar-title" data-tauri-drag-region="deep">
              <Show when={p.session.host && p.session.host !== "local"}>
                <span
                  class="wb-host"
                  role="img"
                  aria-label={`SSH · ${p.session.host.replace(/^ssh:/, "")}`}
                  title={`SSH · ${p.session.host.replace(/^ssh:/, "")}`}
                >
                  <Server />
                </span>
              </Show>
              <span class="truncate">{p.session.title}</span>
            </div>
            <Show when={p.onOpenSessionMenu}>
              <button
                ref={titleActionsEl}
                type="button"
                class="wb-title-actions"
                classList={{ "has-mcp-error": !!p.session.mcpError }}
                data-session-title-actions
                data-mcp-error={p.session.mcpError ? "true" : undefined}
                aria-label={
                  p.session.mcpError
                    ? "Session actions (MCP server error)"
                    : "Session actions"
                }
                aria-haspopup="menu"
                title={
                  p.session.mcpError
                    ? "Session actions — MCP server error"
                    : "Session actions"
                }
                onClick={(e) => {
                  e.stopPropagation();
                  p.onOpenSessionMenu?.({
                    anchor: e.currentTarget,
                    invoker: e.currentTarget,
                  });
                }}
              >
                <Ellipsis />
                <Show when={p.session.mcpError}>
                  <span
                    class="wb-mcp-error-dot"
                    data-mcp-error-dot
                    aria-hidden="true"
                  />
                </Show>
              </button>
            </Show>
            <Show when={formatNonPolytomeHarness(p.session.harnessType)}>
              {(harness) => (
                <button
                  type="button"
                  class="wb-harness-pill"
                  data-harness-pill=""
                  data-harness-type={harness().raw}
                  data-tooltip-toggle=""
                  data-ui-control="true"
                  title={harness().tooltip}
                  aria-label={`${harness().label}. ${harness().tooltip}`}
                  onClick={(e) => toggleTooltipForElement(e.currentTarget)}
                >
                  <Terminal aria-hidden="true" />
                  <span class="wb-harness-pill-label">{harness().label}</span>
                </button>
              )}
            </Show>
          </div>
          <Show when={p.session.reloadStatus}>
            {(st) => (
              <div class="wb-reload-wrap">
                <button
                  ref={reloadBtnEl}
                  type="button"
                  class="wb-reload-status"
                  classList={{
                    "is-attention": st().phase === "needs_attention",
                    "is-waiting": st().phase === "waiting_for_idle",
                    "is-reloading": st().phase === "reloading",
                  }}
                  data-reload-status
                  data-reload-phase={st().phase}
                  aria-haspopup="dialog"
                  aria-expanded={reloadOpen()}
                  onClick={() => setReloadOpen((open) => !open)}
                >
                  <span class="wb-reload-dot" aria-hidden="true" />
                  <span class="truncate">{st().label}</span>
                </button>
                <Show when={reloadOpen()}>
                  <Portal
                    mount={
                      reloadBtnEl?.closest(".shell") ??
                      document.querySelector(".shell") ??
                      document.body
                    }
                  >
                    <div
                      ref={reloadPopoverEl}
                      class="wb-reload-popover"
                      data-reload-status-popover
                      role="dialog"
                      aria-label="Config reload status"
                      style={{
                        top: `${reloadPos().top}px`,
                        left: `${reloadPos().left}px`,
                      }}
                    >
                      <div class="wb-reload-popover-head">
                        <strong>{st().label}</strong>
                        <button
                          ref={reloadCloseEl}
                          type="button"
                          class="wb-reload-close"
                          aria-label="Close reload status"
                          onClick={() => {
                            setReloadOpen(false);
                            reloadBtnEl?.focus();
                          }}
                        >
                          <X />
                        </button>
                      </div>
                      <p class="wb-reload-detail">{st().detail}</p>
                      <Show when={(st().failed?.length ?? 0) > 0}>
                        <div class="wb-reload-meta">
                          <strong>Failed subsystems:</strong>{" "}
                          {st().failed!.join(", ")}
                        </div>
                      </Show>
                      <Show when={(st().failed_details?.length ?? 0) > 0}>
                        <ul class="wb-reload-details-list">
                          <For each={st().failed_details!}>
                            {(entry) => <li>{entry}</li>}
                          </For>
                        </ul>
                      </Show>
                      <Show when={(st().unknown_fields?.length ?? 0) > 0}>
                        <div class="wb-reload-meta">
                          <strong>Unexpected fields:</strong>{" "}
                          {st().unknown_fields!.join(", ")}
                        </div>
                      </Show>
                      <p class="wb-reload-note muted">
                        Config reload does not rotate live credentials or
                        shell-only changes without restarting.
                      </p>
                      <Show when={st().can_retry && p.client?.reloadDaemon}>
                        <div class="wb-reload-actions">
                          <button
                            ref={reloadRetryEl}
                            type="button"
                            class="primary"
                            data-reload-retry
                            onClick={() => {
                              setReloadOpen(false);
                              reloadBtnEl?.focus();
                              void p.client?.reloadDaemon?.(sessionId);
                            }}
                          >
                            Retry
                          </button>
                        </div>
                      </Show>
                    </div>
                  </Portal>
                </Show>
              </div>
            )}
          </Show>
          <div
            class="wb-actions"
            role="toolbar"
            aria-label="Session actions"
          >
            <button
              type="button"
              class="wb-overview-trigger"
              data-overview-trigger
              data-overview-attention={overviewAttention() ? "true" : undefined}
              title={shortcutTitle(
                "Session overview",
                binding("overview") ? pretty(binding("overview")) : undefined,
              )}
              aria-label="Overview"
              aria-haspopup="dialog"
              aria-expanded={overviewOpen()}
              classList={{
                chosen: overviewOpen(),
                "has-attention": overviewAttention(),
              }}
              onClick={() => toggleOverview()}
            >
              <Layers />
              <span class="wb-overview-label">Overview</span>
              <Show when={overviewAttention()}>
                <span
                  class="wb-overview-dot"
                  data-overview-attention-dot
                  aria-hidden="true"
                />
              </Show>
            </button>
            <Show when={!isSidebarOpen()}>
              <button
                type="button"
                class="wb-drawer-toggle"
                data-toggle-drawer
                title={shortcutTitle(
                  "Expand right sidebar",
                  binding("toggleDrawer")
                    ? pretty(binding("toggleDrawer"))
                    : undefined,
                )}
                aria-label="Expand right sidebar"
                aria-expanded={false}
                onClick={() => toggleSidebar()}
              >
                <PanelRight />
              </button>
            </Show>
          </div>
        </div>
        <Show when={!isFull()}>{p.banner}</Show>
        {untrack(() => p.renderPane(conversation))}
      </section>
      <Show when={effectiveLayout() === "split"}>
        <div
          class="wb-resize"
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label="Resize right sidebar"
          aria-valuemin={MIN_SIDEBAR_WIDTH}
          aria-valuemax={Math.max(
            MIN_SIDEBAR_WIDTH,
            containerWidth() - MIN_MAIN_WIDTH,
          )}
          aria-valuenow={liveSplitAriaValueNow()}
          data-workbench-resizer
          classList={{ dragging: draggingResize() }}
          onPointerDown={startResize}
          onKeyDown={onResizeKeyDown}
          onDblClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setSplitWidth(undefined);
            setDragSplitWidth(null);
            if (workbenchEl) {
              workbenchEl.style.removeProperty("--right-sidebar-width");
              delete workbenchEl.dataset.hasSplitWidth;
              const rs = workbenchEl.querySelector<HTMLElement>(
                "[data-right-sidebar]",
              );
              if (rs) {
                const w = Math.round(rs.getBoundingClientRect().width);
                if (w > 0) setMeasuredSplitWidth(w);
              }
            }
            flushPersistNow();
            window.dispatchEvent(new CustomEvent("pt-resize-end"));
          }}
        />
      </Show>
      <Show when={isSidebarOpen()}>
        <RightSidebar
          tabs={tabs()}
          activeTabId={activeTabId()}
          pulsedTabId={pulsedTabId()}
          layout={effectiveLayout()}
          narrow={narrow()}
          banner={p.banner}
          availablePanes={availablePanes()}
          isTabDirty={(tabId) => isTabDirty(sessionId, tabId)}
          pendingCloseTab={pendingCloseTab()}
          closeSaveBusy={closeSaveBusy()}
          resolvePane={resolvePane}
          renderPane={p.renderPane}
          onSelectTab={selectTab}
          onPinTab={pinTab}
          onCloseTab={closeTab}
          onCloseOtherTabs={closeOtherTabs}
          onCloseTabsToRight={closeTabsToRight}
          onReorderTab={reorderTab}
          onConfirmSaveClose={(tabId) => void confirmSaveClose(tabId)}
          onConfirmDiscardClose={confirmDiscardClose}
          onCancelClose={cancelPendingClose}
          onOpenPane={openPane}
          onOpenSearch={p.onOpenSearch}
          launcherOpen={launcherOpen()}
          onNewTab={openLauncher}
          onDismissLauncher={() => setLauncherOpen(false)}
          onToggleZoom={toggleZoom}
          onCollapse={toggleSidebar}
        />
      </Show>
      <Show when={isFull() && !floatingComposer()}>
        <button
          type="button"
          class="float-button"
          classList={{ "is-waiting": !!p.session.waiting }}
          data-floating-composer-toggle
          data-waiting={p.session.waiting ? "true" : undefined}
          title={p.session.waiting ? "Compose · waiting for input" : "Compose"}
          aria-label={
            p.session.waiting ? "Compose, waiting for input" : "Compose"
          }
          onClick={() => {
            setFloatingComposer(true);
            focusChatComposer();
          }}
        >
          <MessageSquare />
          <span>Compose</span>
          <Show when={p.session.waiting}>
            <span
              class="float-waiting-badge"
              data-floating-waiting-badge
              aria-hidden="true"
            >
              <span class="float-waiting-dot" />
              <span>Waiting</span>
            </span>
          </Show>
        </button>
      </Show>
    </div>
  );
}
