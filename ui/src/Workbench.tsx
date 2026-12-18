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
import { Check, Copy } from "lucide-solid";
import type {
  SessionWorkbenchState,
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
import type { StripActions } from "./Strip";

export type { StripActions };

export function Workbench(p: {
  session: Session;
  client?: Client;
  register: (api: StripActions) => void;
  renderPane: (pane: Pane) => JSX.Element;
  onSidebarOpenChange?: (open: boolean) => void;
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

  const [tabs, setTabs] = createSignal<WorkbenchTabState[]>(initial.tabs);
  const [activeTabId, setActiveTabId] = createSignal<string | null>(
    initial.active_tab_id ?? null,
  );
  const [sidebarOpen, setSidebarOpen] = createSignal<boolean>(initial.open);
  const [copiedId, setCopiedId] = createSignal(false);

  let mainEl!: HTMLElement;
  let copyTimer: number | undefined;
  let scrollPersistTimer: number | undefined;
  let pendingScrollFlush = false;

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
    return {
      open: sidebarOpen(),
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
    p.onSidebarOpenChange?.(sidebarOpen());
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

  function openPane(pane: Pane) {
    if (pane.id === "chat" || pane.kind === "conversation") {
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
    setSidebarOpen(true);
    flushPersistNow();
  }

  function selectTab(tabId: string) {
    if (!tabs().some((t) => t.id === tabId)) return;
    setActiveTabId(tabId);
    setSidebarOpen(true);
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
      setSidebarOpen(false);
    } else if (activeTabId() === tabId) {
      const fallback = next[Math.max(0, idx - 1)] ?? next[0];
      setActiveTabId(fallback?.id ?? null);
    }
    flushPersistNow();
  }

  function toggleSidebar() {
    setSidebarOpen(!sidebarOpen());
    flushPersistNow();
  }

  function cycleTab(delta: 1 | -1) {
    const list = tabs();
    if (list.length === 0) return;
    if (!sidebarOpen()) {
      setSidebarOpen(true);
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
      action: (a: Action) => {
        if (a === "toggleDrawer") toggleSidebar();
        else if (a === "nextPane") cycleTab(1);
        else if (a === "prevPane") cycleTab(-1);
        else if (a === "composer") focusChatComposer();
      },
    });
    onCleanup(() => {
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
      data-workbench
      data-sidebar-open={sidebarOpen() ? "true" : "false"}
    >
      <section class="workbench-main pane" data-pane="chat" ref={mainEl}>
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
                    sidebarOpen() && activeTabId() === pane.id;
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
      <Show when={sidebarOpen()}>
        <RightSidebar
          tabs={tabs()}
          activeTabId={activeTabId()}
          availablePanes={availablePanes()}
          resolvePane={resolvePane}
          renderPane={p.renderPane}
          onSelectTab={selectTab}
          onCloseTab={closeTab}
          onOpenPane={openPane}
          onCollapse={toggleSidebar}
        />
      </Show>
    </div>
  );
}
