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
  Check,
  Copy,
  Layers,
  MessageSquare,
  MoreHorizontal,
  X,
} from "lucide-solid";
import { hasOpenModal } from "./Modal";
import type {
  ResolvedTranscriptPath,
  SessionWorkbenchState,
  WorkbenchLayout,
  WorkbenchTabState,
} from "./bridge-contract";
import type { Action } from "./keys";
import {
  conversation,
  local,
  persist,
  writeClipboard,
  type Client,
  type Pane,
  type Session,
} from "./model";
import {
  clearFileBuffer,
  isHtmlRelPath,
  isTabDirty,
  saveFileBuffer,
  seedPaneScroll,
  setFileJumpLine,
  setFileResolution,
  setHtmlSourceMode,
  subscribePaneScroll,
} from "./Documents";
import { setDiffFilterRequest } from "./DiffViewer";
import {
  MAX_CLOSED_TABS,
  RightSidebar,
  iconForTabKind,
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
    pin?: boolean;
  }) => void;
  pinTab: (tabId: string) => void;
  pinActiveTab: () => void;
  closeTab: (tabId: string) => void;
  closeActiveTab: () => boolean;
  reopenClosedTab: () => boolean;
  action: (a: Action) => void;
  cycleLayout: () => void;
};
export type StripActions = WorkbenchActions;

const NARROW_QUERY = "(max-width: 900px)";
const MIN_SIDEBAR_WIDTH = 240;
const MIN_MAIN_WIDTH = 280;
const COMPACT_BAR_MAX = 720;
const COMPACT_LAUNCHER_W = 25;
const COMPACT_LAUNCHER_GAP = 2;
const WIDE_LAUNCHER_GAP = 4;
const OVERFLOW_BTN_RESERVE = 36;

function estimateWideLauncherWidth(title: string | undefined): number {
  return Math.min(150, 34 + Math.ceil((title ?? "").length * 7.5));
}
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

export function Workbench(p: {
  session: Session;
  client?: Client;
  register: (api: StripActions) => void;
  renderPane: (
    pane: Pane,
    opts?: { active?: () => boolean },
  ) => JSX.Element;
  onLayoutChange?: (layout: WorkbenchLayout) => void;
  onOpenSearch?: (initialQuery?: string) => void;
  onRecentFile?: (relPath: string) => void;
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
  const [copiedId, setCopiedId] = createSignal(false);
  const [pendingCloseTab, setPendingCloseTab] =
    createSignal<WorkbenchTabState | null>(null);
  const [closeSaveBusy, setCloseSaveBusy] = createSignal(false);
  const [barWidth, setBarWidth] = createSignal(0);
  const [overflowOpen, setOverflowOpen] = createSignal(false);
  const [overflowMenuPos, setOverflowMenuPos] = createSignal({
    top: 48,
    right: 10,
    maxHeight: 280,
  });

  let lastOpenLayout: "split" | "full" =
    initialLayout === "full" ? "full" : "split";
  let workbenchEl!: HTMLDivElement;
  let mainEl!: HTMLElement;
  let barEl: HTMLDivElement | undefined;
  let overflowBtnEl: HTMLButtonElement | undefined;
  let overflowMenuEl: HTMLDivElement | undefined;
  let copyTimer: number | undefined;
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

  const rawSessionId = () =>
    p.session.sessionId || sessionId.split(":").at(-1) || "";

  const availablePanes = createMemo(() => p.session.attachments);
  const headerLauncherPanes = createMemo(() =>
    availablePanes().filter(
      (pane) => pane.id !== "files" && pane.kind !== "terminal",
    ),
  );

  const launcherPartition = createMemo<{ visible: Pane[]; overflow: Pane[] }>(
    () => {
      const panes = headerLauncherPanes();
      const width = barWidth();
      if (panes.length === 0 || width <= 0) {
        return { visible: panes, overflow: [] };
      }
      const compact = width <= COMPACT_BAR_MAX;
      const minHeadWidth = width <= 420 ? 120 : 160;
      const budget = Math.max(0, width - 26 - minHeadWidth);
      const gap = compact ? COMPACT_LAUNCHER_GAP : WIDE_LAUNCHER_GAP;
      const overviewW = compact
        ? COMPACT_LAUNCHER_W
        : estimateWideLauncherWidth("Overview");
      const widths = panes.map((pane) =>
        compact ? COMPACT_LAUNCHER_W : estimateWideLauncherWidth(pane.title),
      );
      const totalAll =
        overviewW + widths.reduce((sum, w) => sum + gap + w, 0);
      if (totalAll <= budget) {
        return { visible: panes, overflow: [] };
      }
      const inlineBudget = Math.max(0, budget - OVERFLOW_BTN_RESERVE);
      let used = overviewW;
      let visibleCount = 0;
      for (let i = 0; i < widths.length; i++) {
        const nextUsed = used + gap + widths[i]!;
        if (nextUsed <= inlineBudget) {
          used = nextUsed;
          visibleCount = i + 1;
        } else {
          break;
        }
      }
      if (
        visibleCount === 0 &&
        widths.length > 0 &&
        overviewW + gap + widths[0]! + OVERFLOW_BTN_RESERVE <= width - 26 - 90
      ) {
        visibleCount = 1;
      }
      return {
        visible: panes.slice(0, visibleCount),
        overflow: panes.slice(visibleCount),
      };
    },
  );

  function updateOverflowMenuPos() {
    if (!overflowBtnEl) return;
    const rect = overflowBtnEl.getBoundingClientRect();
    const top = Math.round(rect.bottom + 4);
    const right = Math.max(8, Math.round(window.innerWidth - rect.right));
    const maxHeight = Math.max(
      120,
      Math.min(320, window.innerHeight - top - 12),
    );
    setOverflowMenuPos({ top, right, maxHeight });
  }

  function focusOverflowMenuItem(edge: "first" | "last") {
    requestAnimationFrame(() => {
      const items = overflowMenuEl?.querySelectorAll<HTMLElement>(
        '[role="menuitem"]',
      );
      if (!items || items.length === 0) return;
      const target = edge === "last" ? items[items.length - 1] : items[0];
      target?.focus();
    });
  }

  function openOverflowMenu(focusEdge?: "first" | "last") {
    updateOverflowMenuPos();
    setOverflowOpen(true);
    if (focusEdge) focusOverflowMenuItem(focusEdge);
  }

  function toggleOverflowMenu() {
    if (overflowOpen()) {
      setOverflowOpen(false);
      return;
    }
    openOverflowMenu();
  }

  function onOverflowTriggerKeyDown(ev: KeyboardEvent) {
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      openOverflowMenu("first");
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      openOverflowMenu("last");
      return;
    }
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      if (overflowOpen()) {
        setOverflowOpen(false);
      } else {
        openOverflowMenu("first");
      }
      return;
    }
    if (ev.key === "Tab" && overflowOpen()) {
      setOverflowOpen(false);
    }
  }

  function onOverflowMenuKeyDown(ev: KeyboardEvent) {
    const items = Array.from(
      overflowMenuEl?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
    );
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      setOverflowOpen(false);
      overflowBtnEl?.focus();
      return;
    }
    if (ev.key === "Tab") {
      setOverflowOpen(false);
      return;
    }
    if (items.length === 0) return;
    const activeIdx = items.indexOf(document.activeElement as HTMLElement);
    if (ev.key === "ArrowDown") {
      ev.preventDefault();
      const next = activeIdx < 0 ? 0 : (activeIdx + 1) % items.length;
      items[next]?.focus();
      return;
    }
    if (ev.key === "ArrowUp") {
      ev.preventDefault();
      const prev = activeIdx <= 0 ? items.length - 1 : activeIdx - 1;
      items[prev]?.focus();
      return;
    }
    if (ev.key === "Home") {
      ev.preventDefault();
      items[0]?.focus();
      return;
    }
    if (ev.key === "End") {
      ev.preventDefault();
      items[items.length - 1]?.focus();
      return;
    }
    if (ev.key === "Enter" || ev.key === " ") {
      if (activeIdx >= 0) {
        ev.preventDefault();
        ev.stopPropagation();
        items[activeIdx]?.click();
      }
    }
  }

  createEffect(() => {
    if (launcherPartition().overflow.length === 0 && overflowOpen()) {
      setOverflowOpen(false);
    }
  });

  createEffect(() => {
    if (!overflowOpen()) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (
        target &&
        (overflowMenuEl?.contains(target) || overflowBtnEl?.contains(target))
      ) {
        return;
      }
      setOverflowOpen(false);
    };
    const onReposition = () => updateOverflowMenuPos();
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", onReposition);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", onReposition);
    });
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
    () => forceCloseTab(TERMINAL_PANE.id, { wasDirty: false }),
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
    const pin = !!opts?.pin || pane.id === "files" || pane.kind === "terminal";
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
          setTabs(promoted.map((t, i) => (i === previewIdx ? nextTab : t)));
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
    pin?: boolean;
  }) {
    if (opts?.filterPaths && opts.filterPaths.length > 0) {
      setDiffFilterRequest(sessionId, {
        paths: opts.filterPaths,
        banner: opts.filterBanner ?? "Working copy · may include other edits",
        workspace: opts.workspace ?? null,
      });
    }
    openPane(
      { id: "jj", kind: "diff", title: "JJ diff" },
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

  function forceCloseTab(tabId: string, opts?: { wasDirty?: boolean }) {
    const cur = tabs();
    const idx = cur.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
    const closing = cur[idx];
    const wasDirty = opts?.wasDirty ?? isTabDirty(sessionId, tabId);
    if (!closing.preview || wasDirty) {
      const closedEntry: WorkbenchTabState = {
        id: closing.id,
        kind: closing.kind,
        title: closing.title,
        scroll_top: scrollTops.get(closing.id) ?? closing.scroll_top ?? 0,
        closed_index: idx,
      };
      const nextClosed = [
        ...closedTabs().filter((t) => t.id !== closing.id),
        closedEntry,
      ].slice(-MAX_CLOSED_TABS);
      setClosedTabs(nextClosed);
    }
    const next = cur.filter((t) => t.id !== tabId);
    setTabs(next);
    if (next.length === 0) {
      setActiveTabId(null);
      setLayout("hidden");
      setFloatingComposer(false);
    } else if (activeTabId() === tabId) {
      const fallback = next[Math.max(0, idx - 1)] ?? next[0];
      setActiveTabId(fallback?.id ?? null);
    }
    flushPersistNow();
  }

  function closeTab(tabId: string) {
    const closing = tabs().find((t) => t.id === tabId);
    if (!closing) return;
    if (isTabDirty(sessionId, tabId)) {
      setPendingCloseTab(closing);
      return;
    }
    if (pendingCloseTab()?.id === tabId) setPendingCloseTab(null);
    clearFileBuffer(sessionId, tabId);
    forceCloseTab(tabId, { wasDirty: false });
  }

  function closeActiveTab(): boolean {
    if (!isSidebarOpen()) return false;
    const id = activeTabId();
    if (!id || !tabs().some((t) => t.id === id)) return false;
    closeTab(id);
    return true;
  }

  async function confirmSaveClose(tabId: string) {
    if (closeSaveBusy()) return;
    setCloseSaveBusy(true);
    try {
      const outcome = await saveFileBuffer(sessionId, tabId);
      if (pendingCloseTab()?.id === tabId) setPendingCloseTab(null);
      if (!tabs().some((t) => t.id === tabId)) return;
      if (outcome === "saved" && !isTabDirty(sessionId, tabId)) {
        forceCloseTab(tabId, { wasDirty: true });
      } else {
        selectTab(tabId);
      }
    } finally {
      setCloseSaveBusy(false);
    }
  }

  function confirmDiscardClose(tabId: string) {
    clearFileBuffer(sessionId, tabId);
    setPendingCloseTab(null);
    forceCloseTab(tabId, { wasDirty: true });
  }

  function isClosedTabAvailable(entry: WorkbenchTabState): boolean {
    if (
      entry.kind === "file" ||
      entry.kind === "terminal" ||
      entry.kind === "diff"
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
    setActiveTabId(restored.id);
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
      return;
    }
    openPane(TERMINAL_PANE, { pin: true });
  }

  function toggleSidebar() {
    if (effectiveLayout() !== "hidden") {
      if (!narrow()) {
        lastOpenLayout = layout() === "full" ? "full" : "split";
      }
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

  function cycleLayout() {
    const cur = effectiveLayout();
    if (narrow()) {
      applyLayout(cur === "hidden" ? "split" : "hidden");
      return;
    }
    if (cur === "hidden") applyLayout("split");
    else if (cur === "split") applyLayout("full");
    else applyLayout("hidden");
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
    setDraggingResize(true);

    const applyWidth = (width: number) => {
      workbenchEl.style.setProperty("--right-sidebar-width", `${width}px`);
      committedWidth = width;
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

  function cycleTab(delta: 1 | -1) {
    const list = tabs();
    if (list.length === 0) return;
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

  function focusChatComposer() {
    requestAnimationFrame(() => {
      const comp = mainEl?.querySelector<HTMLElement>("[data-composer]");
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

  async function copySessionId(sid: string) {
    if (!sid) return;
    const ok = await writeClipboard(sid);
    if (!ok) return;
    clearTimeout(copyTimer);
    setCopiedId(true);
    copyTimer = window.setTimeout(() => setCopiedId(false), 1400);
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
    const onOverviewStateEvent = (ev: Event) => {
      const detail = (
        ev as CustomEvent<{ session_key?: string; open?: boolean }>
      ).detail;
      if (detail?.session_key && detail.session_key !== sessionId) return;
      setOverviewOpen(!!detail?.open);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (hasOpenModal()) return;
      if (ev.key === "Escape" && overflowOpen()) {
        ev.preventDefault();
        ev.stopPropagation();
        setOverflowOpen(false);
        overflowBtnEl?.focus();
        return;
      }
      if (ev.key === "Escape" && pendingCloseTab() && !closeSaveBusy()) {
        ev.preventDefault();
        ev.stopPropagation();
        setPendingCloseTab(null);
      }
    };
    const syncBarWidth = () => {
      if (barEl) setBarWidth(Math.round(barEl.clientWidth));
    };
    syncBarWidth();
    const barObserver =
      typeof ResizeObserver !== "undefined" && barEl
        ? new ResizeObserver(() => {
            if (workbenchEl?.closest('[data-resizing="true"]')) return;
            syncBarWidth();
            if (overflowOpen()) updateOverflowMenuPos();
          })
        : null;
    if (barEl) barObserver?.observe(barEl);
    const onResizeEnd = () => {
      syncContainerWidth();
      syncBarWidth();
      if (overflowOpen()) updateOverflowMenuPos();
    };
    window.addEventListener("pt-resize-end", onResizeEnd);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pt-pin-tab", onPinTabEvent);
    window.addEventListener("pt-open-file", onOpenFileEvent);
    window.addEventListener("pt-session-overview-state", onOverviewStateEvent);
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
      cycleLayout,
      action: (a: Action) => {
        if (a === "toggleDrawer") toggleSidebar();
        else if (a === "toggleTerminal") toggleTerminal();
        else if (a === "openFiles") openPane(FILES_PANE, { pin: true });
        else if (a === "openReview") openDiff({ pin: true });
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
      barObserver?.disconnect();
      stopResizeDrag?.();
      unsubScroll();
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pt-pin-tab", onPinTabEvent);
      window.removeEventListener("pt-open-file", onOpenFileEvent);
      window.removeEventListener("pt-session-overview-state", onOverviewStateEvent);
      window.removeEventListener("pt-resize-end", onResizeEnd);
      window.removeEventListener("keydown", onKeyDown, true);
      clearTimeout(copyTimer);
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
        <div class="bar workbench-bar" ref={barEl}>
          <div class="wb-bar-head">
            <span class="truncate">{p.session.title}</span>
            <Show when={rawSessionId()}>
              {(sid) => (
                <button
                  type="button"
                  class="wb-session-id"
                  data-copy-session-id
                  title={`Copy session ID (${sid()})`}
                  aria-label={`Copy session ID (${sid()})`}
                  onClick={() => void copySessionId(sid())}
                >
                  <Show when={copiedId()} fallback={<Copy />}>
                    <Check />
                  </Show>
                  <code class="truncate">
                    {copiedId() ? "Copied" : sid()}
                  </code>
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
            class="workbench-launchers"
            role="toolbar"
            aria-label="Session panes"
          >
            <button
              type="button"
              class="wb-launcher wb-overview-trigger"
              data-overview-trigger
              title="Session overview (⌥O)"
              aria-label="Overview"
              aria-haspopup="dialog"
              aria-expanded={overviewOpen()}
              classList={{ chosen: overviewOpen() }}
              onClick={() => toggleOverview()}
            >
              <Layers />
              <span class="wb-launcher-label">Overview</span>
            </button>
            <For each={launcherPartition().visible}>
              {(pane) => {
                const Icon = iconForTabKind(
                  paneKindToTabKind(pane.kind),
                  pane.id,
                );
                const isOpen = () => tabs().some((t) => t.id === pane.id);
                const isActive = () =>
                  isSidebarOpen() && activeTabId() === pane.id;
                return (
                  <button
                    type="button"
                    class="wb-launcher"
                    data-open-pane={pane.id}
                    data-drawer-item={pane.id}
                    title={`Open ${pane.title}`}
                    aria-label={pane.title}
                    aria-pressed={isActive()}
                    classList={{ open: isOpen(), chosen: isActive() }}
                    onClick={() => openPane(pane)}
                    onDblClick={(e) => {
                      e.preventDefault();
                      openPane(pane, { pin: true });
                    }}
                  >
                    <Icon />
                    <span class="wb-launcher-label truncate">{pane.title}</span>
                  </button>
                );
              }}
            </For>
            <Show when={launcherPartition().overflow.length > 0}>
              <button
                ref={overflowBtnEl}
                type="button"
                class="wb-launcher wb-launcher-overflow"
                data-wb-launcher-overflow
                title={`More workspace actions (${launcherPartition().overflow.length})`}
                aria-label="More workspace actions"
                aria-haspopup="menu"
                aria-expanded={overflowOpen()}
                classList={{
                  chosen:
                    overflowOpen() ||
                    launcherPartition().overflow.some(
                      (pane) => isSidebarOpen() && activeTabId() === pane.id,
                    ),
                }}
                onClick={() => toggleOverflowMenu()}
                onKeyDown={onOverflowTriggerKeyDown}
              >
                <MoreHorizontal />
              </button>
            </Show>
          </div>
        </div>
        {untrack(() => p.renderPane(conversation))}
      </section>
      <Show when={effectiveLayout() === "split"}>
        <div
          class="wb-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize right sidebar"
          data-workbench-resizer
          classList={{ dragging: draggingResize() }}
          onPointerDown={startResize}
          onDblClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setSplitWidth(undefined);
            if (workbenchEl) {
              workbenchEl.style.removeProperty("--right-sidebar-width");
              delete workbenchEl.dataset.hasSplitWidth;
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
          layout={effectiveLayout()}
          narrow={narrow()}
          availablePanes={availablePanes()}
          isTabDirty={(tabId) => isTabDirty(sessionId, tabId)}
          pendingCloseTab={pendingCloseTab()}
          closeSaveBusy={closeSaveBusy()}
          resolvePane={resolvePane}
          renderPane={p.renderPane}
          onSelectTab={selectTab}
          onPinTab={pinTab}
          onCloseTab={closeTab}
          onConfirmSaveClose={(tabId) => void confirmSaveClose(tabId)}
          onConfirmDiscardClose={confirmDiscardClose}
          onCancelClose={() => setPendingCloseTab(null)}
          onOpenPane={openPane}
          onOpenSearch={p.onOpenSearch}
          onToggleZoom={toggleZoom}
          onCollapse={toggleSidebar}
        />
      </Show>
      <Show when={overflowOpen() && launcherPartition().overflow.length > 0}>
        <div
          ref={overflowMenuEl}
          class="wb-launcher-menu scroll"
          data-wb-launcher-menu
          role="menu"
          aria-label="More workspace actions"
          onKeyDown={onOverflowMenuKeyDown}
          style={{
            top: `${overflowMenuPos().top}px`,
            right: `${overflowMenuPos().right}px`,
            "max-height": `${overflowMenuPos().maxHeight}px`,
          }}
        >
          <For each={launcherPartition().overflow}>
            {(pane) => {
              const Icon = iconForTabKind(
                paneKindToTabKind(pane.kind),
                pane.id,
              );
              const isOpen = () => tabs().some((t) => t.id === pane.id);
              const isActive = () =>
                isSidebarOpen() && activeTabId() === pane.id;
              return (
                <button
                  type="button"
                  role="menuitem"
                  class="wb-launcher-menu-item"
                  data-open-pane={pane.id}
                  data-drawer-item={pane.id}
                  data-wb-launcher-menu-item={pane.id}
                  classList={{ open: isOpen(), chosen: isActive() }}
                  onClick={() => {
                    setOverflowOpen(false);
                    openPane(pane);
                  }}
                >
                  <Icon />
                  <span class="truncate">{pane.title}</span>
                </button>
              );
            }}
          </For>
        </div>
      </Show>
      <Show when={isFull() && !floatingComposer()}>
        <button
          type="button"
          class="float-button"
          data-floating-composer-toggle
          title="Compose"
          aria-label="Compose"
          onClick={() => {
            setFloatingComposer(true);
            focusChatComposer();
          }}
        >
          <MessageSquare />
          <span>Compose</span>
        </button>
      </Show>
    </div>
  );
}
