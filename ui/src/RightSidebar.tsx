import {
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  onCleanup,
  onMount,
  untrack,
  type JSX,
} from "solid-js";
import {
  Bot,
  FileCode2,
  FileText,
  FolderOpen,
  FolderTree,
  GitCompare,
  Info,
  ListChecks,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Pin,
  Plus,
  Search,
  SquareTerminal,
  Terminal,
  X,
} from "lucide-solid";
import type {
  SessionWorkbenchState,
  WorkbenchLayout,
  WorkbenchTabKind,
  WorkbenchTabState,
} from "./bridge-contract";
import type { Pane, PaneKind } from "./model";
import { formatBoundaryWhitespace } from "./OverviewPopover";
import { ContextMenu, type ContextMenuItem } from "./ContextMenu";
import { binding, pretty } from "./keys";

const VALID_TAB_KINDS = new Set<WorkbenchTabKind>([
  "job",
  "subagent",
  "diff",
  "artifact",
  "plan",
  "todos",
  "file",
  "terminal",
  "session_info",
]);

export function paneKindToTabKind(kind: PaneKind): WorkbenchTabKind {
  switch (kind) {
    case "job":
      return "job";
    case "agent":
      return "subagent";
    case "diff":
      return "diff";
    case "artifact":
    case "surface":
      return "artifact";
    case "plan":
      return "plan";
    case "todos":
      return "todos";
    case "file":
      return "file";
    case "terminal":
      return "terminal";
    case "session_info":
      return "session_info";
    default:
      return "artifact";
  }
}

export function tabKindToPaneKind(kind: WorkbenchTabKind): PaneKind {
  if (kind === "subagent") return "agent";
  return kind;
}

export function iconForTabKind(kind: WorkbenchTabKind, tabId?: string) {
  if (tabId === "files") return FolderTree;
  switch (kind) {
    case "job":
      return Terminal;
    case "subagent":
      return Bot;
    case "diff":
      return GitCompare;
    case "todos":
      return ListChecks;
    case "file":
      return FileCode2;
    case "terminal":
      return SquareTerminal;
    case "session_info":
      return Info;
    case "plan":
    case "artifact":
    default:
      return FileText;
  }
}

const VALID_LAYOUTS = new Set<WorkbenchLayout>(["hidden", "split", "full"]);
export const MAX_CLOSED_TABS = 20;

function normalizeTabItem(
  item: unknown,
  allowPreview: boolean,
  allowClosedIndex = false,
): WorkbenchTabState | null {
  if (!item || typeof item !== "object") return null;
  const rec = item as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  const kind = rec.kind as WorkbenchTabKind;
  if (!id || !VALID_TAB_KINDS.has(kind)) return null;
  const title =
    typeof rec.title === "string" && rec.title.trim() ? rec.title : id;
  const rawScroll = Number(rec.scroll_top);
  const scroll_top =
    Number.isFinite(rawScroll) && rawScroll > 0 ? rawScroll : 0;
  const rawClosedIdx = Number(rec.closed_index);
  const closed_index =
    allowClosedIndex &&
    rec.closed_index !== undefined &&
    Number.isInteger(rawClosedIdx) &&
    rawClosedIdx >= 0
      ? rawClosedIdx
      : undefined;
  return {
    id,
    kind,
    title,
    scroll_top,
    ...(allowPreview && rec.preview === true ? { preview: true } : {}),
    ...(closed_index !== undefined ? { closed_index } : {}),
  };
}

export function normalizeWorkbenchState(raw: unknown): SessionWorkbenchState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { open: false, layout: "hidden", active_tab_id: null, tabs: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawTabs = Array.isArray(obj.tabs) ? obj.tabs : [];
  const seen = new Set<string>();
  const tabs: WorkbenchTabState[] = [];
  let previewSeen = false;
  for (const item of rawTabs) {
    const normalized = normalizeTabItem(item, !previewSeen);
    if (!normalized || seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    if (normalized.preview) previewSeen = true;
    tabs.push(normalized);
  }
  const rawClosed = Array.isArray(obj.closed_tabs) ? obj.closed_tabs : [];
  const closedDedup: WorkbenchTabState[] = [];
  for (const item of rawClosed) {
    const normalized = normalizeTabItem(item, false, true);
    if (!normalized || seen.has(normalized.id)) continue;
    const prevIdx = closedDedup.findIndex((t) => t.id === normalized.id);
    if (prevIdx >= 0) closedDedup.splice(prevIdx, 1);
    closedDedup.push(normalized);
  }
  const closed_tabs = closedDedup.slice(-MAX_CLOSED_TABS);
  const rawActive =
    typeof obj.active_tab_id === "string" ? obj.active_tab_id : null;
  const active_tab_id =
    rawActive && seen.has(rawActive)
      ? rawActive
      : (tabs[0]?.id ?? null);
  const rawOpen = typeof obj.open === "boolean" ? obj.open : tabs.length > 0;
  const rawLayout =
    typeof obj.layout === "string" && VALID_LAYOUTS.has(obj.layout as WorkbenchLayout)
      ? (obj.layout as WorkbenchLayout)
      : rawOpen
        ? "split"
        : "hidden";
  const open = rawLayout !== "hidden";
  const rawWidth = Number(obj.split_width);
  const split_width =
    Number.isFinite(rawWidth) && rawWidth >= 200 ? Math.round(rawWidth) : undefined;
  return {
    open,
    layout: rawLayout,
    split_width,
    active_tab_id,
    tabs,
    ...(closed_tabs.length > 0 ? { closed_tabs } : {}),
  };
}

export interface CloseWorkbenchTabsInput {
  tabs: readonly WorkbenchTabState[];
  closedTabs?: readonly WorkbenchTabState[];
  activeTabId: string | null;
  layout: WorkbenchLayout;
  targetIds: readonly string[];
  preferredActiveId?: string | null;
  getScrollTop?: (tab: WorkbenchTabState) => number;
}

export interface CloseWorkbenchTabsResult {
  changed: boolean;
  closedIds: string[];
  tabs: WorkbenchTabState[];
  closedTabs: WorkbenchTabState[];
  activeTabId: string | null;
  layout: WorkbenchLayout;
}

export function closeWorkbenchTabs(
  input: CloseWorkbenchTabsInput,
): CloseWorkbenchTabsResult {
  const {
    tabs,
    activeTabId,
    layout,
    targetIds,
    preferredActiveId,
    getScrollTop,
  } = input;
  const baseClosedTabs = [...(input.closedTabs ?? [])];
  if (targetIds.length === 0 || tabs.length === 0) {
    return {
      changed: false,
      closedIds: [],
      tabs: [...tabs],
      closedTabs: baseClosedTabs,
      activeTabId,
      layout,
    };
  }

  const targetSet = new Set(targetIds);
  // Process targets in reverse visual order so pushing onto the closedTabs
  // LIFO stack restores original visual tab order when reopened via Shift+Cmd+T.
  const closingIndices: number[] = [];
  for (let i = tabs.length - 1; i >= 0; i -= 1) {
    if (targetSet.has(tabs[i]!.id)) {
      closingIndices.push(i);
    }
  }

  if (closingIndices.length === 0) {
    return {
      changed: false,
      closedIds: [],
      tabs: [...tabs],
      closedTabs: baseClosedTabs,
      activeTabId,
      layout,
    };
  }

  const closedSet = new Set<string>();
  const closedIds: string[] = [];
  const newlyClosed: WorkbenchTabState[] = [];
  for (const idx of closingIndices) {
    const closing = tabs[idx]!;
    closedSet.add(closing.id);
    closedIds.push(closing.id);
    const rawScroll = getScrollTop ? getScrollTop(closing) : closing.scroll_top;
    newlyClosed.push({
      id: closing.id,
      kind: closing.kind,
      title: closing.title,
      scroll_top: Number.isFinite(rawScroll) && rawScroll > 0 ? rawScroll : 0,
      closed_index: idx,
    });
  }

  const nextClosedTabs = [
    ...baseClosedTabs.filter((t) => !closedSet.has(t.id)),
    ...newlyClosed,
  ].slice(-MAX_CLOSED_TABS);

  const nextTabs = tabs.filter((t) => !closedSet.has(t.id));

  let nextActiveTabId = activeTabId;
  let nextLayout = layout;
  if (nextTabs.length === 0) {
    nextActiveTabId = null;
    nextLayout = "hidden";
  } else if (
    !nextActiveTabId ||
    !nextTabs.some((t) => t.id === nextActiveTabId)
  ) {
    const firstClosedIdx = closingIndices[closingIndices.length - 1]!;
    const fallback =
      (preferredActiveId && nextTabs.find((t) => t.id === preferredActiveId)) ||
      nextTabs[Math.max(0, firstClosedIdx - 1)] ||
      nextTabs[0];
    nextActiveTabId = fallback?.id ?? null;
  }

  return {
    changed: true,
    closedIds,
    tabs: nextTabs,
    closedTabs: nextClosedTabs,
    activeTabId: nextActiveTabId,
    layout: nextLayout,
  };
}

export function RightSidebar(p: {
  tabs: WorkbenchTabState[];
  activeTabId: string | null;
  pulsedTabId?: string | null;
  layout: WorkbenchLayout;
  narrow?: boolean;
  banner?: JSX.Element;
  availablePanes: Pane[];
  isTabDirty?: (tabId: string) => boolean;
  pendingCloseTab?: WorkbenchTabState | null;
  closeSaveBusy?: boolean;
  resolvePane: (tab: WorkbenchTabState) => Pane;
  renderPane: (
    pane: Pane,
    opts?: { active?: () => boolean },
  ) => JSX.Element;
  onSelectTab: (tabId: string) => void;
  onPinTab: (tabId: string) => void;
  onCloseTab: (
    tabId: string,
    opts?: {
      initiator?: Element | null;
      activeBeforeClose?: Element | null;
    },
  ) => void;
  onCloseOtherTabs?: (tabId: string) => void;
  onCloseTabsToRight?: (tabId: string) => void;
  onReorderTab?: (fromId: string, toIndex: number) => void;
  onConfirmSaveClose?: (tabId: string) => void;
  onConfirmDiscardClose?: (tabId: string) => void;
  onCancelClose?: () => void;
  onOpenPane: (pane: Pane, opts?: { pin?: boolean }) => void;
  onOpenSearch?: (initialQuery?: string) => void;
  launcherOpen?: boolean;
  onNewTab?: () => void;
  onDismissLauncher?: () => void;
  onToggleZoom: () => void;
  onCollapse: () => void;
}) {
  const [emptyQuery, setEmptyQuery] = createSignal("");
  let searchInputEl: HTMLInputElement | undefined;
  const tablistId = createUniqueId();
  const tabDomId = (id: string) => `${tablistId}-tab-${encodeURIComponent(id)}`;
  const panelDomId = (id: string) =>
    `${tablistId}-panel-${encodeURIComponent(id)}`;
  const [canScrollLeft, setCanScrollLeft] = createSignal(false);
  const [canScrollRight, setCanScrollRight] = createSignal(false);
  const activeTab = createMemo(() =>
    p.tabs.find((t) => t.id === p.activeTabId) ?? null,
  );
  const showingLauncher = createMemo(() => !activeTab() || !!p.launcherOpen);

  createEffect(() => {
    if (p.launcherOpen) {
      requestAnimationFrame(() => {
        searchInputEl?.focus({ preventScroll: true });
      });
    }
  });

  const reviewPane = createMemo<Pane>(
    () =>
      p.availablePanes.find((x) => x.id === "jj" || x.kind === "diff") ?? {
        id: "jj",
        kind: "diff",
        title: "Diff",
      },
  );
  const filesPane = createMemo<Pane>(
    () =>
      p.availablePanes.find((x) => x.id === "files") ?? {
        id: "files",
        kind: "file",
        title: "Files",
      },
  );
  const terminalPane = createMemo<Pane>(
    () =>
      p.availablePanes.find(
        (x) => x.id === "terminal" || x.kind === "terminal",
      ) ?? {
        id: "terminal",
        kind: "terminal",
        title: "Terminal",
      },
  );
  const sessionInfoPane = createMemo<Pane>(
    () =>
      p.availablePanes.find(
        (x) => x.id === "session_info" || x.kind === "session_info",
      ) ?? {
        id: "session_info",
        kind: "session_info",
        title: "Session Info",
      },
  );

  type QuickActionItem = {
    id: "review" | "files" | "terminal" | "session_info";
    paneId: string;
    label: string;
    keywords: string;
    icon: typeof GitCompare;
    run: (pin?: boolean) => void;
  };

  const quickActions = createMemo<QuickActionItem[]>(() => [
    {
      id: "review",
      paneId: reviewPane().id,
      label: "Review",
      keywords: "review diff changes jj git",
      icon: GitCompare,
      run: (pin) => p.onOpenPane(reviewPane(), pin ? { pin: true } : undefined),
    },
    {
      id: "files",
      paneId: filesPane().id,
      label: "Open file",
      keywords: "open file files tree browse explorer",
      icon: FolderOpen,
      run: () => p.onOpenPane(filesPane(), { pin: true }),
    },
    {
      id: "terminal",
      paneId: terminalPane().id,
      label: "Terminal",
      keywords: "terminal shell console pty",
      icon: SquareTerminal,
      run: () => p.onOpenPane(terminalPane(), { pin: true }),
    },
    {
      id: "session_info",
      paneId: sessionInfoPane().id,
      label: "Session info",
      keywords:
        "session info mcp servers plugins skills lsp effective tools diagnostics settings",
      icon: Info,
      run: () => p.onOpenPane(sessionInfoPane(), { pin: true }),
    },
  ]);

  const backgroundTasks = createMemo(() =>
    p.availablePanes.filter(
      (pane) => pane.kind === "job" || pane.kind === "agent",
    ),
  );

  const normalizedQuery = createMemo(() => emptyQuery().trim().toLowerCase());

  const filteredActions = createMemo(() => {
    const q = normalizedQuery();
    if (!q) return quickActions();
    return quickActions().filter(
      (a) =>
        a.label.toLowerCase().includes(q) || a.keywords.includes(q),
    );
  });

  const filteredTasks = createMemo(() => {
    const q = normalizedQuery();
    if (!q) return backgroundTasks();
    return backgroundTasks().filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q) ||
        (t.status?.toLowerCase().includes(q) ?? false),
    );
  });

  const tabIds = createMemo(
    () => p.tabs.map((t) => t.id),
    undefined,
    {
      equals: (a, b) =>
        a.length === b.length && a.every((id, i) => id === b[i]),
    },
  );
  const [mountedTabIds, setMountedTabIds] = createSignal<ReadonlySet<string>>(
    new Set(
      p.activeTabId && p.tabs.some((t) => t.id === p.activeTabId)
        ? [p.activeTabId]
        : [],
    ),
  );
  createEffect(() => {
    const openIds = new Set(tabIds());
    const activeId = p.activeTabId;
    setMountedTabIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (openIds.has(id)) next.add(id);
        else changed = true;
      }
      if (activeId && openIds.has(activeId) && !next.has(activeId)) {
        next.add(activeId);
        changed = true;
      }
      return changed ? next : prev;
    });
  });
  let tabsEl: HTMLDivElement | undefined;
  let dirtySaveBtnEl: HTMLButtonElement | undefined;
  let stopTabDrag: (() => void) | undefined;
  let suppressTabClick = false;
  let pendingCloseInitiator: {
    tabId: string;
    activeBeforePointerDown: Element | null;
    initiatorEl: Element;
  } | null = null;
  const mountedAt = performance.now();

  createEffect(() => {
    const pending = p.pendingCloseTab;
    if (!pending) return;
    const prevFocus =
      document.activeElement instanceof HTMLElement &&
      document.activeElement !== document.body
        ? document.activeElement
        : null;
    queueMicrotask(() => {
      if (p.pendingCloseTab?.id === pending.id) {
        dirtySaveBtnEl?.focus({ preventScroll: true });
      }
    });
    onCleanup(() => {
      if (
        prevFocus &&
        prevFocus.isConnected &&
        !prevFocus.closest("[hidden], [inert]")
      ) {
        queueMicrotask(() => {
          if (
            !p.pendingCloseTab &&
            prevFocus.isConnected &&
            !prevFocus.closest("[hidden], [inert]")
          ) {
            prevFocus.focus({ preventScroll: true });
          }
        });
      }
    });
  });

  const [draggingTabId, setDraggingTabId] = createSignal<string | null>(null);
  const [dropIndicator, setDropIndicator] = createSignal<{
    tabId: string;
    side: "before" | "after";
  } | null>(null);
  const [tabCtxMenu, setTabCtxMenu] = createSignal<{
    tabId: string;
    x: number;
    y: number;
    invoker?: HTMLElement | null;
  } | null>(null);

  const ctxMenuTab = createMemo(() => {
    const menu = tabCtxMenu();
    if (!menu) return null;
    const idx = p.tabs.findIndex((t) => t.id === menu.tabId);
    if (idx < 0) return null;
    return { tab: p.tabs[idx], index: idx };
  });

  createEffect(() => {
    const menu = tabCtxMenu();
    if (menu && !p.tabs.some((t) => t.id === menu.tabId)) {
      setTabCtxMenu(null);
    }
  });

  function startTabReorder(e: PointerEvent, tabId: string) {
    if (e.button !== 0 || p.tabs.length <= 1 || !tabsEl) return;
    if (
      e.target instanceof Element &&
      e.target.closest(".rs-tab-close")
    ) {
      return;
    }
    stopTabDrag?.();
    const startX = e.clientX;
    const startY = e.clientY;
    let started = false;
    let pendingTargetIndex: number | null = null;

    const computeDrop = (clientX: number) => {
      if (!tabsEl) return;
      const tabEls = Array.from(
        tabsEl.querySelectorAll<HTMLElement>("[data-tab-id]"),
      );
      const fromIdx = p.tabs.findIndex((t) => t.id === tabId);
      if (fromIdx < 0 || tabEls.length === 0) return;

      let slotIdx = tabEls.length;
      for (let i = 0; i < tabEls.length; i++) {
        const rect = tabEls[i].getBoundingClientRect();
        if (clientX < rect.left + rect.width / 2) {
          slotIdx = i;
          break;
        }
      }
      const targetIdx = slotIdx > fromIdx ? slotIdx - 1 : slotIdx;
      pendingTargetIndex = targetIdx;
      if (targetIdx === fromIdx) {
        setDropIndicator(null);
      } else if (slotIdx < tabEls.length) {
        setDropIndicator({
          tabId: tabEls[slotIdx].dataset.tabId || "",
          side: "before",
        });
      } else {
        setDropIndicator({
          tabId: tabEls[tabEls.length - 1].dataset.tabId || "",
          side: "after",
        });
      }
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.isTrusted && ev.buttons === 0) {
        finish(false);
        return;
      }
      if (!started) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) {
          return;
        }
        started = true;
        setTabCtxMenu(null);
        setDraggingTabId(tabId);
      }
      ev.preventDefault();
      computeDrop(ev.clientX);
    };

    const finish = (commit: boolean) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("blur", onCancel);
      stopTabDrag = undefined;
      if (started) {
        const fromIdx = p.tabs.findIndex((t) => t.id === tabId);
        if (
          commit &&
          pendingTargetIndex !== null &&
          fromIdx >= 0 &&
          pendingTargetIndex !== fromIdx
        ) {
          p.onReorderTab?.(tabId, pendingTargetIndex);
        }
        suppressTabClick = true;
        window.setTimeout(() => {
          suppressTabClick = false;
        }, 0);
      }
      setDraggingTabId(null);
      setDropIndicator(null);
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);

    stopTabDrag = () => finish(false);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("blur", onCancel);
  }

  onCleanup(() => {
    stopTabDrag?.();
  });

  const updateTabsOverflow = () => {
    const container = tabsEl;
    if (!container) {
      setCanScrollLeft(false);
      setCanScrollRight(false);
      return;
    }
    setCanScrollLeft(container.scrollLeft > 1);
    setCanScrollRight(
      container.scrollLeft + container.clientWidth < container.scrollWidth - 1,
    );
  };

  const scrollActiveTabIntoView = (activeId: string | null) => {
    const container = tabsEl;
    if (!container || !activeId) return;
    const target = Array.from(
      container.querySelectorAll<HTMLElement>("[data-tab-id]"),
    ).find((el) => el.dataset.tabId === activeId);
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
    updateTabsOverflow();
  };

  createEffect(() => {
    const activeId = p.activeTabId;
    const count = p.tabs.length;
    if (!activeId || count === 0) {
      updateTabsOverflow();
      return;
    }
    scrollActiveTabIntoView(activeId);
    const rafId = requestAnimationFrame(() => scrollActiveTabIntoView(activeId));
    onCleanup(() => cancelAnimationFrame(rafId));
  });

  onMount(() => {
    const container = tabsEl;
    if (!container) return;
    const onScroll = () => updateTabsOverflow();
    const onWheel = (e: WheelEvent) => {
      if (container.scrollWidth <= container.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
        e.preventDefault();
        container.scrollLeft += e.deltaY;
        updateTabsOverflow();
      }
    };
    container.addEventListener("scroll", onScroll, { passive: true });
    container.addEventListener("wheel", onWheel, { passive: false });
    updateTabsOverflow();
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        scrollActiveTabIntoView(p.activeTabId);
        updateTabsOverflow();
      });
      ro.observe(container);
    }
    onCleanup(() => {
      container.removeEventListener("scroll", onScroll);
      container.removeEventListener("wheel", onWheel);
      ro?.disconnect();
    });
  });

  return (
    <aside
      class="right-sidebar"
      data-right-sidebar
      data-layout={p.layout}
      aria-label="Right sidebar"
    >
      <div class="rs-tabbar" data-tauri-drag-region>
        <div
          class="rs-tabs"
          data-tauri-drag-region
          role="tablist"
          aria-label="Open tabs"
          classList={{
            "is-reordering": draggingTabId() !== null,
            "fade-left": canScrollLeft(),
            "fade-right": canScrollRight(),
          }}
          data-scroll-left={canScrollLeft() ? "true" : undefined}
          data-scroll-right={canScrollRight() ? "true" : undefined}
          ref={tabsEl}
        >
          <For each={p.tabs}>
            {(tab, idx) => {
              const Icon = iconForTabKind(tab.kind, tab.id);
              const isActive = () => p.activeTabId === tab.id && !showingLauncher();
              const isDirty = () => !!p.isTabDirty?.(tab.id);
              const isDragging = () => draggingTabId() === tab.id;
              const isRestored = () => p.pulsedTabId === tab.id;
              const dropSide = () => {
                const ind = dropIndicator();
                return ind && ind.tabId === tab.id ? ind.side : undefined;
              };
              return (
                <div
                  class="rs-tab"
                  classList={{
                    active: isActive(),
                    "rs-tab-preview": !!tab.preview,
                    "rs-tab-dirty": isDirty(),
                    "rs-tab-restored": isRestored(),
                    dragging: isDragging(),
                  }}
                  data-tab-id={tab.id}
                  data-tab-kind={tab.kind}
                  data-preview={tab.preview ? "true" : undefined}
                  data-dirty={isDirty() ? "true" : undefined}
                  data-restored={isRestored() ? "true" : undefined}
                  data-drop-side={dropSide()}
                  onPointerDown={(e) => startTabReorder(e, tab.id)}
                  onMouseDown={(e) => {
                    if (e.button === 1) e.preventDefault();
                  }}
                  onAuxClick={(e) => {
                    if (e.button !== 1) return;
                    e.preventDefault();
                    e.stopPropagation();
                    setTabCtxMenu(null);
                    p.onCloseTab(tab.id, {
                      initiator: e.currentTarget,
                      activeBeforeClose: document.activeElement,
                    });
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const tabBtn =
                      e.currentTarget.querySelector<HTMLElement>('[role="tab"]') ??
                      (e.currentTarget as HTMLElement);
                    setTabCtxMenu({
                      tabId: tab.id,
                      x: e.clientX,
                      y: e.clientY,
                      invoker: tabBtn,
                    });
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    id={tabDomId(tab.id)}
                    class="rs-tab-btn"
                    tabIndex={
                      (activeTab()?.id ?? p.tabs[0]?.id) === tab.id ? 0 : -1
                    }
                    aria-selected={isActive()}
                    aria-controls={panelDomId(tab.id)}
                    title={
                      isDirty()
                        ? `${tab.title} (unsaved changes)`
                        : tab.preview
                          ? `${tab.title} (preview — double-click to pin)`
                          : tab.title
                    }
                    onClick={() => {
                      if (suppressTabClick) return;
                      p.onSelectTab(tab.id);
                    }}
                    onKeyDown={(e) => {
                      if (
                        e.key !== "ArrowLeft" &&
                        e.key !== "ArrowRight" &&
                        e.key !== "Home" &&
                        e.key !== "End"
                      ) {
                        return;
                      }
                      const list = p.tabs;
                      if (list.length === 0) return;
                      e.preventDefault();
                      const curIdx = idx();
                      const nextIdx =
                        e.key === "Home"
                          ? 0
                          : e.key === "End"
                            ? list.length - 1
                            : (curIdx +
                                (e.key === "ArrowRight" ? 1 : -1) +
                                list.length) %
                              list.length;
                      const nextTab = list[nextIdx];
                      if (!nextTab) return;
                      p.onSelectTab(nextTab.id);
                      requestAnimationFrame(() => {
                        tabsEl
                          ?.querySelector<HTMLButtonElement>(
                            `[data-tab-id="${CSS.escape(nextTab.id)}"] .rs-tab-btn`,
                          )
                          ?.focus();
                      });
                    }}
                    onDblClick={(e) => {
                      e.stopPropagation();
                      if (tab.preview) {
                        p.onPinTab(tab.id);
                      } else if (!p.narrow && performance.now() - mountedAt >= 600) {
                        e.preventDefault();
                        p.onToggleZoom();
                      }
                    }}
                  >
                    <Icon />
                    <span class="truncate preserve-space">{formatBoundaryWhitespace(tab.title)}</span>
                  </button>
                  <button
                    type="button"
                    class="rs-tab-close"
                    data-tab-close={tab.id}
                    title={`Close ${tab.title}`}
                    aria-label={`Close ${tab.title}`}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      if (e.button === 0) e.preventDefault();
                      pendingCloseInitiator = {
                        tabId: tab.id,
                        activeBeforePointerDown: document.activeElement,
                        initiatorEl: e.currentTarget,
                      };
                    }}
                    onMouseDown={(e) => {
                      if (e.button === 0) e.preventDefault();
                    }}
                    onPointerCancel={() => {
                      if (pendingCloseInitiator?.tabId === tab.id) {
                        pendingCloseInitiator = null;
                      }
                    }}
                    onClick={(e) => {
                      e.stopPropagation();
                      const captured =
                        pendingCloseInitiator?.tabId === tab.id
                          ? pendingCloseInitiator
                          : null;
                      pendingCloseInitiator = null;
                      p.onCloseTab(tab.id, {
                        initiator: captured?.initiatorEl ?? e.currentTarget,
                        activeBeforeClose:
                          captured?.activeBeforePointerDown ??
                          document.activeElement,
                      });
                    }}
                  >
                    <Show when={isDirty()}>
                      <span class="rs-tab-dirty-dot" data-tab-dirty-dot aria-label="Unsaved changes">•</span>
                    </Show>
                    <X />
                  </button>
                </div>
              );
            }}
          </For>
        </div>
        <button
          type="button"
          class="rs-new-tab"
          classList={{ active: showingLauncher() && p.tabs.length > 0 }}
          data-rs-new-tab
          title={
            binding("newTab")
              ? `New tab (${pretty(binding("newTab"))})`
              : "New tab"
          }
          aria-label="New tab"
          onClick={() => {
            p.onNewTab?.();
            requestAnimationFrame(() => {
              searchInputEl?.focus({ preventScroll: true });
            });
          }}
        >
          <Plus />
        </button>
        <Show when={!p.narrow}>
          <button
            type="button"
            class="rs-zoom"
            data-right-sidebar-zoom
            title={(() => {
              const label =
                p.layout === "full"
                  ? "Restore split view"
                  : "Maximize right sidebar";
              const chord = binding("zoom");
              return chord ? `${label} (${pretty(chord)})` : label;
            })()}
            aria-label={
              p.layout === "full"
                ? "Restore split view"
                : "Maximize right sidebar"
            }
            onClick={(e) => {
              if (e.detail >= 2 && performance.now() - mountedAt < 600) return;
              p.onToggleZoom();
            }}
          >
            <Show when={p.layout === "full"} fallback={<Maximize2 />}>
              <Minimize2 />
            </Show>
          </button>
        </Show>
        <button
          type="button"
          class="rs-collapse"
          data-right-sidebar-close
          data-toggle-drawer
          title={
            binding("toggleDrawer")
              ? `Collapse right sidebar (${pretty(binding("toggleDrawer"))})`
              : "Collapse right sidebar"
          }
          aria-label="Collapse right sidebar"
          aria-expanded={true}
          onClick={(e) => {
            if (e.detail >= 2 && performance.now() - mountedAt < 600) return;
            p.onCollapse();
          }}
        >
          <PanelRightClose />
        </button>
      </div>
      <Show when={p.layout === "full"}>{p.banner}</Show>
      <Show when={p.pendingCloseTab}>
        {(tab) => (
          <div
            class="rs-dirty-confirm"
            data-dirty-close-confirm
            role="alertdialog"
            aria-label={`Unsaved changes in ${tab().title}`}
          >
            <span class="file-external-msg">
              Unsaved changes in {tab().title}
            </span>
            <span class="muted">·</span>
            <button
              ref={dirtySaveBtnEl}
              type="button"
              class="file-external-btn primary"
              data-dirty-close-save
              disabled={p.closeSaveBusy}
              onClick={() => p.onConfirmSaveClose?.(tab().id)}
            >
              {p.closeSaveBusy ? "Saving…" : "Save & close"}
            </button>
            <button
              type="button"
              class="file-external-btn"
              data-dirty-close-discard
              disabled={p.closeSaveBusy}
              onClick={() => p.onConfirmDiscardClose?.(tab().id)}
            >
              Discard
            </button>
            <button
              type="button"
              class="file-external-btn"
              data-dirty-close-cancel
              disabled={p.closeSaveBusy}
              onClick={() => p.onCancelClose?.()}
            >
              Cancel
            </button>
          </div>
        )}
      </Show>
      <div class="rs-body">
        <Show when={showingLauncher()}>
          <div class="rs-empty" data-rs-empty>
            <div class="rs-empty-search-row">
              <div class="rs-search-pill">
                <Search class="rs-search-icon" />
                <input
                  ref={searchInputEl}
                  type="text"
                  class="rs-search-input"
                  data-rs-empty-search
                  placeholder="Search files or commands…"
                  aria-label="Search files or commands"
                  value={emptyQuery()}
                  onInput={(e) => setEmptyQuery(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      if (emptyQuery()) {
                        e.preventDefault();
                        setEmptyQuery("");
                        return;
                      }
                      if (p.launcherOpen && p.tabs.length > 0) {
                        e.preventDefault();
                        p.onDismissLauncher?.();
                        return;
                      }
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      const firstAction = filteredActions()[0];
                      if (firstAction) {
                        setEmptyQuery("");
                        firstAction.run();
                        return;
                      }
                      const firstTask = filteredTasks()[0];
                      if (firstTask) {
                        setEmptyQuery("");
                        p.onOpenPane(firstTask);
                        return;
                      }
                      const trimmed = emptyQuery().trim();
                      setEmptyQuery("");
                      p.onOpenSearch?.(trimmed || undefined);
                    }
                  }}
                />
              </div>
            </div>

            <div class="rs-action-list" data-rs-quick-actions>
              <For each={filteredActions()}>
                {(action) => {
                  const Icon = action.icon;
                  return (
                    <button
                      type="button"
                      class="rs-action-btn"
                      data-rs-action={action.id}
                      data-quick-open-pane={action.paneId}
                      onClick={() => {
                        setEmptyQuery("");
                        action.run();
                      }}
                      onDblClick={(e) => {
                        e.preventDefault();
                        setEmptyQuery("");
                        action.run(true);
                      }}
                    >
                      <Icon class="rs-action-icon" />
                      <span class="truncate">{action.label}</span>
                    </button>
                  );
                }}
              </For>
              <Show
                when={
                  normalizedQuery().length > 0 &&
                  filteredActions().length === 0 &&
                  filteredTasks().length === 0 &&
                  !!p.onOpenSearch
                }
              >
                <button
                  type="button"
                  class="rs-action-btn"
                  data-rs-action="palette"
                  onClick={() => {
                    const trimmed = emptyQuery().trim();
                    setEmptyQuery("");
                    p.onOpenSearch?.(trimmed || undefined);
                  }}
                >
                  <Search class="rs-action-icon" />
                  <span class="truncate">
                    Search “{emptyQuery().trim()}” in command palette…
                  </span>
                </button>
              </Show>
            </div>

            <section class="rs-bg-tasks" data-rs-bg-tasks>
              <div class="rs-bg-tasks-head">
                <span class="rs-bg-tasks-title">Background tasks</span>
                <span class="rs-count-pill" data-rs-bg-tasks-count>
                  {filteredTasks().length}
                </span>
              </div>
              <Show when={filteredTasks().length > 0}>
                <div class="rs-bg-task-list">
                  <For each={filteredTasks()}>
                    {(task) => {
                      const Icon =
                        task.kind === "agent" ? Bot : Terminal;
                      return (
                        <button
                          type="button"
                          class="rs-bg-task-btn"
                          data-rs-bg-task={task.id}
                          data-quick-open-pane={task.id}
                          onClick={() => {
                            setEmptyQuery("");
                            p.onOpenPane(task);
                          }}
                          onDblClick={(e) => {
                            e.preventDefault();
                            setEmptyQuery("");
                            p.onOpenPane(task, { pin: true });
                          }}
                        >
                          <Icon class="rs-action-icon" />
                          <span class="rs-bg-task-label truncate">
                            {task.title}
                          </span>
                          <Show when={task.status}>
                            {(st) => (
                              <span
                                class={`rs-bg-task-status is-${st()}`}
                                data-rs-task-status={st()}
                              >
                                {st()}
                              </span>
                            )}
                          </Show>
                        </button>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </section>
          </div>
        </Show>
        <For each={tabIds()}>
          {(tabId) => {
            const tab = createMemo(() => p.tabs.find((t) => t.id === tabId));
            const isMounted = () => mountedTabIds().has(tabId);
            const isActive = () => p.activeTabId === tabId && !showingLauncher();
            return (
              <Show when={isMounted() && !!tab()}>
                <section
                  id={panelDomId(tabId)}
                  class="pane rs-pane"
                  role={isActive() ? "tabpanel" : undefined}
                  aria-labelledby={isActive() ? tabDomId(tabId) : undefined}
                  data-pane={tabId}
                  data-tab-pane={tab()?.kind}
                  data-tab-active={isActive() ? "true" : undefined}
                  hidden={!isActive()}
                >
                  {untrack(() =>
                    p.renderPane(p.resolvePane(tab()!), { active: isActive }),
                  )}
                </section>
              </Show>
            );
          }}
        </For>
      </div>
      <Show when={tabCtxMenu() && ctxMenuTab()}>
        {(entry) => {
          const menu = () => tabCtxMenu()!;
          const items = (): ContextMenuItem[] => {
            const tab = entry().tab;
            const canCloseOthers = p.tabs.length > 1;
            const canCloseRight =
              entry().index >= 0 && entry().index < p.tabs.length - 1;
            const list: ContextMenuItem[] = [];
            if (tab.preview) {
              list.push(
                {
                  label: "Keep open",
                  icon: () => <Pin />,
                  attrs: { "data-rs-tab-menu-keep-open": "" },
                  onSelect: () => p.onPinTab(tab.id),
                },
                { kind: "separator" },
              );
            }
            list.push(
              {
                label: "Close",
                icon: () => <X />,
                attrs: { "data-rs-tab-menu-close": "" },
                onSelect: () => p.onCloseTab(tab.id),
              },
              {
                label: "Close other tabs",
                disabled: !canCloseOthers,
                attrs: { "data-rs-tab-menu-close-others": "" },
                onSelect: () => p.onCloseOtherTabs?.(tab.id),
              },
              {
                label: "Close tabs to the right",
                disabled: !canCloseRight,
                attrs: { "data-rs-tab-menu-close-right": "" },
                onSelect: () => p.onCloseTabsToRight?.(tab.id),
              },
            );
            return list;
          };
          return (
            <ContextMenu
              x={menu().x}
              y={menu().y}
              items={items()}
              invoker={tabCtxMenu()?.invoker}
              ariaLabel={`Tab actions for ${entry().tab.title}`}
              attrs={{
                "data-rs-tab-context-menu": "",
                "data-tab-id": entry().tab.id,
              }}
              onClose={() => setTabCtxMenu(null)}
            />
          );
        }}
      </Show>
    </aside>
  );
}
