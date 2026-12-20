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
import {
  Bot,
  FileCode2,
  FileText,
  FolderOpen,
  FolderTree,
  GitCompare,
  ListChecks,
  Maximize2,
  Minimize2,
  MoreVertical,
  PanelRightClose,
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
import { binding, pretty } from "./keys";
import { formatBoundaryWhitespace } from "./OverviewPopover";

const VALID_TAB_KINDS = new Set<WorkbenchTabKind>([
  "job",
  "subagent",
  "diff",
  "artifact",
  "plan",
  "todos",
  "file",
  "terminal",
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

export function RightSidebar(p: {
  tabs: WorkbenchTabState[];
  activeTabId: string | null;
  layout: WorkbenchLayout;
  narrow?: boolean;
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
  onCloseTab: (tabId: string) => void;
  onConfirmSaveClose?: (tabId: string) => void;
  onConfirmDiscardClose?: (tabId: string) => void;
  onCancelClose?: () => void;
  onOpenPane: (pane: Pane, opts?: { pin?: boolean }) => void;
  onOpenSearch?: (initialQuery?: string) => void;
  onToggleZoom: () => void;
  onCollapse: () => void;
}) {
  const [emptyQuery, setEmptyQuery] = createSignal("");
  const [emptyMenuOpen, setEmptyMenuOpen] = createSignal(false);
  let emptyMenuEl: HTMLDivElement | undefined;
  let emptyMenuBtnEl: HTMLButtonElement | undefined;

  const activeTab = createMemo(() =>
    p.tabs.find((t) => t.id === p.activeTabId) ?? null,
  );

  const reviewPane = createMemo<Pane>(
    () =>
      p.availablePanes.find((x) => x.id === "jj" || x.kind === "diff") ?? {
        id: "jj",
        kind: "diff",
        title: "JJ diff",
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

  type QuickActionItem = {
    id: "review" | "files" | "terminal";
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
      label: "Open File",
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

  createEffect(() => {
    if (!emptyMenuOpen()) return;
    const onPointerDown = (ev: PointerEvent) => {
      const target = ev.target as Node | null;
      if (
        target &&
        (emptyMenuEl?.contains(target) || emptyMenuBtnEl?.contains(target))
      ) {
        return;
      }
      setEmptyMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        setEmptyMenuOpen(false);
        emptyMenuBtnEl?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
    });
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
  let tabbarDblClickArmed = false;
  const mountedAt = performance.now();

  const scrollActiveTabIntoView = (activeId: string | null) => {
    const container = tabsEl;
    if (!container || !activeId) return;
    const target = Array.from(
      container.querySelectorAll<HTMLElement>("[data-tab-id]"),
    ).find((el) => el.dataset.tabId === activeId);
    target?.scrollIntoView({ block: "nearest", inline: "nearest" });
  };

  createEffect(() => {
    const activeId = p.activeTabId;
    const count = p.tabs.length;
    if (!activeId || count === 0) return;
    scrollActiveTabIntoView(activeId);
    const rafId = requestAnimationFrame(() => scrollActiveTabIntoView(activeId));
    onCleanup(() => cancelAnimationFrame(rafId));
  });

  onMount(() => {
    if (!tabsEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      scrollActiveTabIntoView(p.activeTabId);
    });
    ro.observe(tabsEl);
    onCleanup(() => ro.disconnect());
  });

  return (
    <aside
      class="right-sidebar"
      data-right-sidebar
      data-layout={p.layout}
      aria-label="Right sidebar"
    >
      <div
        class="rs-tabbar"
        role="tablist"
        aria-label="Open tabs"
        onMouseDown={(e) => {
          const onControl =
            e.target instanceof Element &&
            !!e.target.closest("button, input, a, select");
          if (e.detail <= 1) {
            tabbarDblClickArmed = !onControl;
          }
        }}
        onDblClick={(e) => {
          const armed = tabbarDblClickArmed;
          tabbarDblClickArmed = false;
          if (!armed || p.narrow || performance.now() - mountedAt < 600) return;
          if (
            e.target instanceof Element &&
            e.target.closest("button, input, a, select")
          ) {
            return;
          }
          e.preventDefault();
          p.onToggleZoom();
        }}
      >
        <div class="rs-tabs" ref={tabsEl}>
          <For each={p.tabs}>
            {(tab) => {
              const Icon = iconForTabKind(tab.kind, tab.id);
              const isActive = () => p.activeTabId === tab.id;
              const isDirty = () => !!p.isTabDirty?.(tab.id);
              return (
                <div
                  class="rs-tab"
                  classList={{
                    active: isActive(),
                    "rs-tab-preview": !!tab.preview,
                    "rs-tab-dirty": isDirty(),
                  }}
                  data-tab-id={tab.id}
                  data-tab-kind={tab.kind}
                  data-preview={tab.preview ? "true" : undefined}
                  data-dirty={isDirty() ? "true" : undefined}
                >
                  <button
                    type="button"
                    role="tab"
                    class="rs-tab-btn"
                    aria-selected={isActive()}
                    title={
                      isDirty()
                        ? `${tab.title} (unsaved changes)`
                        : tab.preview
                          ? `${tab.title} (preview — double-click to pin)`
                          : tab.title
                    }
                    onClick={() => p.onSelectTab(tab.id)}
                    onDblClick={(e) => {
                      e.stopPropagation();
                      if (tab.preview) p.onPinTab(tab.id);
                    }}
                  >
                    <Icon />
                    <span class="truncate preserve-space">{formatBoundaryWhitespace(tab.title)}</span>
                    <Show when={isDirty()}>
                      <span
                        class="rs-tab-dirty-dot"
                        data-tab-dirty-dot
                        aria-label="Unsaved changes"
                      >
                        •
                      </span>
                    </Show>
                  </button>
                  <button
                    type="button"
                    class="rs-tab-close"
                    data-tab-close={tab.id}
                    title={`Close ${tab.title}`}
                    aria-label={`Close ${tab.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      p.onCloseTab(tab.id);
                    }}
                  >
                    <X />
                  </button>
                </div>
              );
            }}
          </For>
        </div>
        <button
          type="button"
          class="rs-files-btn"
          data-right-sidebar-files
          title={`Open Files (${pretty(binding("openFiles"))})`}
          aria-label="Open Files"
          onClick={(e) => {
            if (e.detail >= 2 && performance.now() - mountedAt < 600) return;
            p.onOpenPane(filesPane(), { pin: true });
          }}
        >
          <FolderTree />
        </button>
        <button
          type="button"
          class="rs-terminal-btn"
          data-right-sidebar-terminal
          title={`Open Terminal (${pretty(binding("toggleTerminal"))})`}
          aria-label="Open Terminal"
          onClick={(e) => {
            if (e.detail >= 2 && performance.now() - mountedAt < 600) return;
            p.onOpenPane(
              { id: "terminal", kind: "terminal", title: "Terminal" },
              { pin: true },
            );
          }}
        >
          <SquareTerminal />
        </button>
        <Show when={!p.narrow}>
          <button
            type="button"
            class="rs-zoom"
            data-right-sidebar-zoom
            title={
              p.layout === "full"
                ? "Restore split view"
                : "Maximize right sidebar"
            }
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
          title="Collapse right sidebar"
          aria-label="Collapse right sidebar"
          onClick={(e) => {
            if (e.detail >= 2 && performance.now() - mountedAt < 600) return;
            p.onCollapse();
          }}
        >
          <PanelRightClose />
        </button>
      </div>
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
        <Show when={!activeTab()}>
          <div class="rs-empty" data-rs-empty>
            <div class="rs-empty-search-row">
              <div class="rs-search-pill">
                <Search class="rs-search-icon" />
                <input
                  type="text"
                  class="rs-search-input"
                  data-rs-empty-search
                  placeholder="Search files or commands…"
                  aria-label="Search files or commands"
                  value={emptyQuery()}
                  onInput={(e) => setEmptyQuery(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape" && emptyQuery()) {
                      e.preventDefault();
                      setEmptyQuery("");
                      return;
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
              <div class="rs-empty-menu-wrap">
                <button
                  ref={emptyMenuBtnEl}
                  type="button"
                  class="rs-empty-menu-btn"
                  data-rs-empty-menu
                  title="Sidebar actions"
                  aria-label="Sidebar actions"
                  aria-haspopup="menu"
                  aria-expanded={emptyMenuOpen()}
                  onClick={() => setEmptyMenuOpen((v) => !v)}
                >
                  <MoreVertical />
                </button>
                <Show when={emptyMenuOpen()}>
                  <div
                    ref={emptyMenuEl}
                    class="rs-empty-menu"
                    role="menu"
                    data-rs-empty-menu-list
                    aria-label="Sidebar actions"
                  >
                    <Show when={p.onOpenSearch}>
                      <button
                        type="button"
                        role="menuitem"
                        class="rs-empty-menu-item"
                        data-rs-empty-menu-search
                        onClick={() => {
                          setEmptyMenuOpen(false);
                          const trimmed = emptyQuery().trim();
                          setEmptyQuery("");
                          p.onOpenSearch?.(trimmed || undefined);
                        }}
                      >
                        <Search />
                        <span>Search files &amp; commands</span>
                      </button>
                    </Show>
                    <For each={quickActions()}>
                      {(action) => {
                        const Icon = action.icon;
                        return (
                          <button
                            type="button"
                            role="menuitem"
                            class="rs-empty-menu-item"
                            onClick={() => {
                              setEmptyMenuOpen(false);
                              setEmptyQuery("");
                              action.run();
                            }}
                          >
                            <Icon />
                            <span>{action.label}</span>
                          </button>
                        );
                      }}
                    </For>
                  </div>
                </Show>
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
                <span class="rs-bg-tasks-title">Background Tasks</span>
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
            const isActive = () => p.activeTabId === tabId;
            return (
              <Show when={isMounted() && !!tab()}>
                <section
                  class="pane rs-pane"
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
    </aside>
  );
}
