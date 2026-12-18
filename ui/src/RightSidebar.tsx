import {
  For,
  Show,
  createEffect,
  createMemo,
  onCleanup,
  onMount,
  untrack,
  type JSX,
} from "solid-js";
import {
  Bot,
  FileCode2,
  FileText,
  GitCompare,
  ListChecks,
  Maximize2,
  Minimize2,
  PanelRightClose,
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

export function iconForTabKind(kind: WorkbenchTabKind) {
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

export function normalizeWorkbenchState(raw: unknown): SessionWorkbenchState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { open: false, layout: "hidden", active_tab_id: null, tabs: [] };
  }
  const obj = raw as Record<string, unknown>;
  const rawTabs = Array.isArray(obj.tabs) ? obj.tabs : [];
  const seen = new Set<string>();
  const tabs: WorkbenchTabState[] = [];
  for (const item of rawTabs) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const kind = rec.kind as WorkbenchTabKind;
    if (!id || seen.has(id) || !VALID_TAB_KINDS.has(kind)) continue;
    seen.add(id);
    const title =
      typeof rec.title === "string" && rec.title.trim() ? rec.title : id;
    const rawScroll = Number(rec.scroll_top);
    const scroll_top =
      Number.isFinite(rawScroll) && rawScroll > 0 ? rawScroll : 0;
    tabs.push({ id, kind, title, scroll_top });
  }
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
  return { open, layout: rawLayout, split_width, active_tab_id, tabs };
}

export function RightSidebar(p: {
  tabs: WorkbenchTabState[];
  activeTabId: string | null;
  layout: WorkbenchLayout;
  widthPx?: number;
  narrow?: boolean;
  availablePanes: Pane[];
  resolvePane: (tab: WorkbenchTabState) => Pane;
  renderPane: (pane: Pane) => JSX.Element;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenPane: (pane: Pane) => void;
  onToggleZoom: () => void;
  onCollapse: () => void;
}) {
  const activeTab = createMemo(() =>
    p.tabs.find((t) => t.id === p.activeTabId) ?? null,
  );
  let tabsEl: HTMLDivElement | undefined;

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
      style={
        p.layout === "split" && p.widthPx
          ? {
              width: `${p.widthPx}px`,
              "flex-basis": `${p.widthPx}px`,
              "flex-grow": 0,
              "flex-shrink": 0,
            }
          : undefined
      }
    >
      <div
        class="rs-tabbar"
        role="tablist"
        aria-label="Open tabs"
        onDblClick={(e) => {
          if (p.narrow) return;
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
              const Icon = iconForTabKind(tab.kind);
              const isActive = () => p.activeTabId === tab.id;
              return (
                <div
                  class="rs-tab"
                  classList={{ active: isActive() }}
                  data-tab-id={tab.id}
                  data-tab-kind={tab.kind}
                >
                  <button
                    type="button"
                    role="tab"
                    class="rs-tab-btn"
                    aria-selected={isActive()}
                    title={tab.title}
                    onClick={() => p.onSelectTab(tab.id)}
                  >
                    <Icon />
                    <span class="truncate">{tab.title}</span>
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
            onClick={() => p.onToggleZoom()}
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
          onClick={() => p.onCollapse()}
        >
          <PanelRightClose />
        </button>
      </div>
      <div class="rs-body">
        <Show
          when={activeTab()?.id}
          keyed
          fallback={
            <div class="rs-empty">
              <p class="muted">Select an item to inspect in the right sidebar.</p>
              <div class="rs-quick-list">
                <For each={p.availablePanes}>
                  {(pane) => {
                    const Icon = iconForTabKind(paneKindToTabKind(pane.kind));
                    return (
                      <button
                        type="button"
                        class="rs-quick-btn"
                        data-quick-open-pane={pane.id}
                        onClick={() => p.onOpenPane(pane)}
                      >
                        <Icon />
                        <span class="truncate">{pane.title}</span>
                      </button>
                    );
                  }}
                </For>
              </div>
            </div>
          }
        >
          {(tabId) => {
            const tab = activeTab()!;
            const pane = p.resolvePane(tab);
            return (
              <section
                class="pane rs-pane"
                data-pane={tabId}
                data-tab-pane={tab.kind}
              >
                {untrack(() => p.renderPane(pane))}
              </section>
            );
          }}
        </Show>
      </div>
    </aside>
  );
}
