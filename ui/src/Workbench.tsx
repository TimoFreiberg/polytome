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
import { Check, Copy, MessageSquare, X } from "lucide-solid";
import type {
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
import { seedPaneScroll, subscribePaneScroll } from "./Documents";
import {
  RightSidebar,
  iconForTabKind,
  normalizeWorkbenchState,
  paneKindToTabKind,
  tabKindToPaneKind,
} from "./RightSidebar";
export type WorkbenchActions = {
  open: (pane: Pane) => void;
  action: (a: Action) => void;
  cycleLayout: () => void;
};
export type StripActions = WorkbenchActions;

const NARROW_QUERY = "(max-width: 900px)";
const MIN_SIDEBAR_WIDTH = 240;
const MIN_MAIN_WIDTH = 280;

export function Workbench(p: {
  session: Session;
  client?: Client;
  register: (api: StripActions) => void;
  renderPane: (pane: Pane) => JSX.Element;
  onLayoutChange?: (layout: WorkbenchLayout) => void;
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
  const [activeTabId, setActiveTabId] = createSignal<string | null>(
    initial.active_tab_id ?? null,
  );
  const [layout, setLayout] = createSignal<WorkbenchLayout>(initialLayout);
  const [splitWidth, setSplitWidth] = createSignal<number | undefined>(
    initial.split_width,
  );
  const [narrow, setNarrow] = createSignal<boolean>(
    typeof window !== "undefined" &&
      (window.innerWidth <= 900 || !!window.matchMedia?.(NARROW_QUERY).matches),
  );
  const [floatingComposer, setFloatingComposer] = createSignal(false);
  const [draggingResize, setDraggingResize] = createSignal(false);
  const [copiedId, setCopiedId] = createSignal(false);

  let lastOpenLayout: "split" | "full" =
    initialLayout === "full" ? "full" : "split";
  let workbenchEl!: HTMLDivElement;
  let mainEl!: HTMLElement;
  let copyTimer: number | undefined;
  let scrollPersistTimer: number | undefined;
  let pendingScrollFlush = false;
  let stopResizeDrag: (() => void) | undefined;

  const effectiveLayout = createMemo<WorkbenchLayout>(() => {
    const raw = layout();
    if (raw === "hidden") return "hidden";
    return narrow() ? "full" : raw;
  });
  const isSidebarOpen = () => effectiveLayout() !== "hidden";
  const isFull = () => effectiveLayout() === "full";

  const rawSessionId = () =>
    p.session.sessionId || sessionId.split(":").at(-1) || "";

  const availablePanes = createMemo(() => p.session.attachments);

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
    return {
      open: curLayout !== "hidden",
      layout: curLayout,
      ...(width ? { split_width: width } : {}),
      active_tab_id: validActive,
      tabs: currentTabs,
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

  function openPane(pane: Pane) {
    if (pane.id === "chat" || pane.kind === "conversation") {
      if (isFull()) {
        setFloatingComposer(true);
      }
      focusChatComposer();
      return;
    }
    const existing = tabs().find((t) => t.id === pane.id);
    if (!existing) {
      const nextTab: WorkbenchTabState = {
        id: pane.id,
        kind: paneKindToTabKind(pane.kind),
        title: pane.title,
        scroll_top: scrollTops.get(pane.id) ?? 0,
      };
      setTabs([...tabs(), nextTab]);
    } else if (pane.title && existing.title !== pane.title) {
      setTabs(
        tabs().map((t) =>
          t.id === pane.id ? { ...t, title: pane.title } : t,
        ),
      );
    }
    setActiveTabId(pane.id);
    if (layout() === "hidden") {
      lastOpenLayout = "split";
      setLayout("split");
    }
    setFloatingComposer(false);
    flushPersistNow();
  }

  function selectTab(tabId: string) {
    if (!tabs().some((t) => t.id === tabId)) return;
    setActiveTabId(tabId);
    if (layout() === "hidden") {
      lastOpenLayout = "split";
      setLayout("split");
    }
    flushPersistNow();
  }

  function closeTab(tabId: string) {
    const cur = tabs();
    const idx = cur.findIndex((t) => t.id === tabId);
    if (idx < 0) return;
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

    const containerWidth = workbenchEl.clientWidth;
    const startRightWidth = sidebarEl.getBoundingClientRect().width;
    const startX = e.clientX;
    const maxRight = Math.max(MIN_SIDEBAR_WIDTH, containerWidth - MIN_MAIN_WIDTH);

    setDraggingResize(true);
    const onMove = (ev: PointerEvent) => {
      if (ev.buttons === 0) {
        finish();
        return;
      }
      const delta = startX - ev.clientX;
      const clamped = Math.round(
        Math.max(MIN_SIDEBAR_WIDTH, Math.min(maxRight, startRightWidth + delta)),
      );
      setSplitWidth(clamped);
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      resizerEl?.removeEventListener("lostpointercapture", finish);
      try {
        if (resizerEl?.hasPointerCapture?.(pointerId)) {
          resizerEl.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore if element is detached or capture was already released.
      }
      stopResizeDrag = undefined;
      if (draggingResize()) {
        setDraggingResize(false);
        flushPersistNow();
      }
    };
    stopResizeDrag = finish;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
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
    const syncNarrow = () => {
      setNarrow(
        window.innerWidth <= 900 || !!window.matchMedia?.(NARROW_QUERY).matches,
      );
    };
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
    window.addEventListener("pagehide", onPageHide);
    p.register({
      open: (pane) => openPane(pane),
      cycleLayout,
      action: (a: Action) => {
        if (a === "toggleDrawer") toggleSidebar();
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
      mq?.removeEventListener?.("change", syncNarrow);
      window.removeEventListener("resize", syncNarrow);
      stopResizeDrag?.();
      unsubScroll();
      window.removeEventListener("pagehide", onPageHide);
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
        <div class="bar workbench-bar">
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
                </button>
              )}
            </Show>
          </div>
          <Show when={availablePanes().length > 0}>
            <div
              class="workbench-launchers"
              role="toolbar"
              aria-label="Session panes"
            >
              <For each={availablePanes()}>
                {(pane) => {
                  const Icon = iconForTabKind(paneKindToTabKind(pane.kind));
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
                      aria-pressed={isActive()}
                      classList={{ open: isOpen(), chosen: isActive() }}
                      onClick={() => openPane(pane)}
                    >
                      <Icon />
                      <span class="truncate">{pane.title}</span>
                    </button>
                  );
                }}
              </For>
            </div>
          </Show>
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
            flushPersistNow();
          }}
        />
      </Show>
      <Show when={isSidebarOpen()}>
        <RightSidebar
          tabs={tabs()}
          activeTabId={activeTabId()}
          layout={effectiveLayout()}
          widthPx={effectiveLayout() === "split" ? splitWidth() : undefined}
          narrow={narrow()}
          availablePanes={availablePanes()}
          resolvePane={resolvePane}
          renderPane={p.renderPane}
          onSelectTab={selectTab}
          onCloseTab={closeTab}
          onOpenPane={openPane}
          onToggleZoom={toggleZoom}
          onCollapse={toggleSidebar}
        />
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
