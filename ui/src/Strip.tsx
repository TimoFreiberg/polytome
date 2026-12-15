import { untrack } from "solid-js";
import {
  For,
  Show,
  createSignal,
  createMemo,
  createEffect,
  onCleanup,
  onMount,
  type JSX,
} from "solid-js";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Maximize2,
  Minimize2,
  X,
  PanelsTopLeft,
  GripVertical,
  Columns2,
  PanelRight,
  MessageSquare,
  Terminal,
  FileText,
  GitCompare,
  ListChecks,
} from "lucide-solid";
import {
  type Client,
  type Session,
  type Pane,
  conversation,
  local,
  persist,
  writeClipboard,
} from "./model";
import type { Action } from "./keys";
export type StripActions = {
  open: (pane: Pane) => void;
  action: (a: Action) => void;
};
export function Strip(p: {
  session: Session;
  client?: Client;
  register: (api: StripActions) => void;
  renderPane: (pane: Pane) => JSX.Element;
}) {
  const key = "layout:" + p.session.id;
  const saved = local<{ ids: string[]; widths: Record<string, number> }>(key, {
    ids: [],
    widths: {},
  });
  const [ids, set] = createSignal(saved.ids),
    [widths, size] = createSignal(saved.widths),
    [focus, select] = createSignal("chat"),
    [max, zoom] = createSignal(""),
    [over, overview] = createSignal(false),
    [drawer, expand] = createSignal<boolean>();
  const views = createMemo(() => [conversation, ...p.session.attachments]);
  const pane = (id: string) => views().find((x) => x.id === id);
  const visible = createMemo(() =>
    Array.from(new Set([...ids(), "chat"])).filter(pane),
  );
  const full = () => drawer() ?? (visible().length === 1 && !max());
  const [floating, float] = createSignal(false);
  const [copiedId, setCopiedId] = createSignal(false);
  let copyTimer: number | undefined;
  const rawSessionId = () =>
    p.session.sessionId || p.session.id.split(":").at(-1) || "";
  async function copySessionId(sid: string) {
    if (!sid) return;
    const ok = await writeClipboard(sid);
    if (!ok) return;
    clearTimeout(copyTimer);
    setCopiedId(true);
    copyTimer = window.setTimeout(() => setCopiedId(false), 1400);
  }
  onCleanup(() => clearTimeout(copyTimer));
  createEffect(() => {
    max();
    float(false);
  });
  const [draggingPane, setDraggingPane] = createSignal("");
  const [dropTargetPane, setDropTargetPane] = createSignal("");
  function startHeaderDrag(e: PointerEvent, id: string) {
    if (e.button !== 0 || max() || visible().length <= 1) return;
    if (
      e.target instanceof Element &&
      e.target.closest("button, input, a, select")
    ) {
      return;
    }
    const startContentX = e.clientX + strip.scrollLeft;
    const startY = e.clientY;
    let active = false;
    let targetId = "";

    const resolveTarget = (clientX: number, clientY: number): string => {
      const hit = document
        .elementFromPoint(clientX, clientY)
        ?.closest<HTMLElement>(".strip > .pane[data-pane]");
      if (hit?.dataset.pane) return hit.dataset.pane;
      const panes = Array.from(
        strip.querySelectorAll<HTMLElement>(":scope > .pane[data-pane]"),
      );
      let best = "";
      let bestDist = Infinity;
      for (const el of panes) {
        const r = el.getBoundingClientRect();
        if (r.width <= 0) continue;
        const mid = r.left + r.width / 2;
        const d = Math.abs(clientX - mid);
        if (d < bestDist) {
          bestDist = d;
          best = el.dataset.pane || "";
        }
      }
      return best;
    };

    const movedEnough = (clientX: number, clientY: number) =>
      Math.hypot(clientX + strip.scrollLeft - startContentX, clientY - startY) >=
      6;

    const onMove = (ev: PointerEvent) => {
      if (!active) {
        if (!movedEnough(ev.clientX, ev.clientY)) return;
        active = true;
        drag = id;
        setDraggingPane(id);
      }
      ev.preventDefault();
      const sr = strip.getBoundingClientRect();
      if (ev.clientX < sr.left + 48) strip.scrollLeft -= 18;
      else if (ev.clientX > sr.right - 48) strip.scrollLeft += 18;
      const over = resolveTarget(ev.clientX, ev.clientY);
      targetId = over && over !== id ? over : "";
      setDropTargetPane(targetId);
    };

    const finish = (commit: boolean, ev?: PointerEvent) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      const didDrag =
        active || (!!ev && movedEnough(ev.clientX, ev.clientY));
      if (didDrag && commit) {
        const finalTarget =
          (ev ? resolveTarget(ev.clientX, ev.clientY) : targetId) || targetId;
        if (finalTarget && finalTarget !== id) {
          const fromIdx = visible().indexOf(id);
          const toIdx = visible().indexOf(finalTarget);
          if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
            move(id, toIdx - fromIdx);
          }
        }
      }
      drag = "";
      setDraggingPane("");
      setDropTargetPane("");
    };
    const onUp = (ev: PointerEvent) => finish(true, ev);
    const onCancel = () => finish(false);

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  }
  let strip!: HTMLDivElement,
    drawerEl!: HTMLDivElement,
    drag = "",
    draggingResize = false,
    cleanup: (() => void) | undefined,
    mirror: number | undefined;
  function flushLayoutPersistence(value = { ids: ids(), widths: widths() }) {
    persist(key, value);
    clearTimeout(mirror);
    mirror = window.setTimeout(() => {
      void p.client
        ?.putStore?.("view_strips", p.session.id, value)
        .catch(() => {});
    }, 160);
  }
  createEffect(() => {
    const value = { ids: ids(), widths: widths() };
    if (draggingResize) return;
    flushLayoutPersistence(value);
  });
  onCleanup(() => {
    if (draggingResize) {
      draggingResize = false;
      flushLayoutPersistence();
    }
    clearTimeout(mirror);
  });
  createEffect(() => {
    if (!visible().includes(focus())) select("chat");
    if (max() && !visible().includes(max())) zoom("");
  });
  function show(id: string, keepDrawerState = false) {
    if (!pane(id)) return;
    if (!visible().includes(id)) {
      if (keepDrawerState && drawer() === undefined) {
        expand(full());
      }
      set([...visible(), id]);
      if (!keepDrawerState) expand(undefined);
    }
    if (max()) zoom(id);
    select(id);
    overview(false);
    requestAnimationFrame(() =>
      Array.from(strip.children)
        .find((el) => el.getAttribute("data-pane") === id)
        ?.scrollIntoView({ block: "nearest", inline: "nearest" }),
    );
  }
  function move(id: string, delta: number) {
    let list = visible().slice(),
      n = list.indexOf(id);
    if (n < 0 || !list[n + delta]) return;
    list.splice(n, 1);
    list.splice(n + delta, 0, id);
    set(list);
  }
  function close(id: string, keepDrawerState = false) {
    let idx = visible().indexOf(id);
    if (keepDrawerState && drawer() === undefined) {
      expand(full());
    }
    set(visible().filter((x) => x !== id));
    zoom("");
    if (!keepDrawerState) expand(undefined);
    show(visible()[Math.max(0, idx - 1)], keepDrawerState);
  }
  function toggleDrawerPane(id: string) {
    if (id !== "chat" && visible().includes(id)) {
      close(id, true);
    } else {
      show(id, true);
    }
  }
  function toggle(id: string) {
    zoom(max() ? "" : id);
    show(id);
  }
  function equalizeAdjacent(index: number) {
    const left = strip.children[index - 1] as HTMLElement | undefined;
    const right = strip.children[index] as HTMLElement | undefined;
    if (!left || !right) return;
    const [a, b] = visible().slice(index - 1, index + 1);
    if (!a || !b) return;
    const total = left.clientWidth + right.clientWidth;
    const half =
      total >= 640
        ? Math.min(total - 320, Math.max(320, Math.round(total / 2)))
        : Math.round(total / 2);
    size({ ...widths(), [a]: half, [b]: total - half });
  }
  function resize(e: PointerEvent, index: number) {
    let left = strip.children[index - 1],
      right = strip.children[index],
      w = left.clientWidth,
      total = w + right.clientWidth,
      x = e.clientX;
    const [a, b] = visible().slice(index - 1, index + 1);
    draggingResize = true;
    const change = (ev: PointerEvent) => {
      const n =
        total >= 640
          ? Math.min(total - 320, Math.max(320, w + ev.clientX - x))
          : Math.max(120, Math.min(total - 120, w + ev.clientX - x));
      size({ ...widths(), [a]: n, [b]: total - n });
    };
    cleanup = () => {
      window.removeEventListener("pointermove", change);
      window.removeEventListener("pointerup", cleanup!);
      window.removeEventListener("pointercancel", cleanup!);
      if (draggingResize) {
        draggingResize = false;
        flushLayoutPersistence();
      }
    };
    window.addEventListener("pointermove", change);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
    e.preventDefault();
  }
  onCleanup(() => cleanup?.());
  function focusChatComposer() {
    requestAnimationFrame(() => {
      const comp = strip.querySelector<HTMLElement>("[data-composer]");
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
  onMount(() =>
    p.register({
      open: (x) => show(x.id),
      action: (a) => {
        const index = visible().indexOf(focus());
        if (a === "overview") overview(!over());
        if (a === "toggleDrawer") expand(!full());
        if (a === "zoom") toggle(focus());
        if (a === "nextPane" || a === "prevPane")
          show(visible()[index + (a === "nextPane" ? 1 : -1)]);
        if (a === "composer") {
          if (max() && max() !== "chat") {
            const next = !floating();
            float(next);
            if (next) focusChatComposer();
          } else {
            show("chat");
            focusChatComposer();
          }
        }
      },
    }),
  );
  return (
    <div class="workspace">
      <div class="strip" ref={strip}>
        <For each={visible()}>
          {(id, i) => (
            <section
              class="pane"
              data-pane={id}
              classList={{ floating: id === "chat" && floating() }}
              hidden={!!max() && max() !== id && !(id === "chat" && floating())}
              style={{
                "flex-basis":
                  max() || visible().length === 1
                    ? "100%"
                    : widths()[id]
                      ? widths()[id] + "px"
                      : "max(50%, 370px)",
              }}
              onPointerDown={() => select(id)}
            >
              <Show when={id === max() && id !== "chat"}>
                <button
                  class="float-button"
                  title="Compose"
                  onClick={() => {
                    const next = !floating();
                    float(next);
                    if (next) focusChatComposer();
                  }}
                >
                  <MessageSquare />
                </button>
              </Show>
              <Show when={i() && !max()}>
                <div
                  class="resize"
                  data-pane-divider={i()}
                  onPointerDown={(e) => resize(e, i())}
                  onDblClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    equalizeAdjacent(i());
                  }}
                />
              </Show>
              <div
                class="bar"
                classList={{
                  "pane-bar-dragging": draggingPane() === id,
                  "pane-bar-drop-target": dropTargetPane() === id,
                }}
                data-pane-header={id}
                onPointerDown={(e) => startHeaderDrag(e, id)}
                onDragStart={(e) => {
                  if (
                    e.target instanceof Element &&
                    e.target.closest("button, input, a, select")
                  ) {
                    e.preventDefault();
                    return;
                  }
                  drag = id;
                  e.dataTransfer?.setData("text/plain", id);
                }}
                onDragOver={(e) => {
                  if (drag && drag !== id) e.preventDefault();
                }}
                onDrop={(e) => {
                  if (!drag || drag === id) return;
                  e.preventDefault();
                  const fromIdx = visible().indexOf(drag);
                  const toIdx = visible().indexOf(id);
                  if (fromIdx >= 0 && toIdx >= 0 && fromIdx !== toIdx) {
                    move(drag, toIdx - fromIdx);
                  }
                  drag = "";
                }}
                onDragEnd={() => {
                  drag = "";
                }}
                onDblClick={(e) => {
                  if (visible().length <= 1) return;
                  if (
                    e.target instanceof Element &&
                    e.target.closest("button, input, a, select")
                  ) {
                    return;
                  }
                  e.preventDefault();
                  toggle(id);
                }}
              >
                <span class="truncate fill">
                  {id === "chat" ? p.session.title : pane(id)?.title}
                </span>
                <Show when={visible().length > 1}>
                  <button title="Pane overview" onClick={() => overview(true)}>
                    <PanelsTopLeft />
                  </button>
                  <button
                    title={max() ? "Restore panes" : "Maximize pane"}
                    onClick={() => toggle(id)}
                  >
                    {max() ? <Minimize2 /> : <Maximize2 />}
                  </button>
                  <Show when={id !== "chat"}>
                    <button title="Close pane" onClick={() => close(id)}>
                      <X />
                    </button>
                  </Show>
                </Show>
              </div>
              {untrack(() => p.renderPane(pane(id)!))}
            </section>
          )}
        </For>
      </div>
      <div class="drawer" ref={drawerEl} classList={{ full: full() }}>
        <div class="bar">
          <button
            title={full() ? "Collapse session drawer" : "Expand session drawer"}
            aria-expanded={full()}
            data-toggle-drawer
            onClick={() => expand(!full())}
          >
            <PanelRight />
          </button>
          <Show when={full()}>Session</Show>
        </div>
        <Show when={rawSessionId()}>
          {(sid) => (
            <div class="drawer-section" data-drawer-section="session">
              <button
                type="button"
                class="drawer-session-id"
                data-copy-session-id
                title={`Copy session ID (${sid()})`}
                onClick={() => void copySessionId(sid())}
              >
                <Show when={copiedId()} fallback={<Copy />}>
                  <Check />
                </Show>
                <Show when={full()}>
                  <code class="truncate">
                    {copiedId() ? "Copied" : sid()}
                  </code>
                </Show>
              </button>
            </div>
          )}
        </Show>
        {(() => {
          const iconFor = (kind: string) =>
            (
              {
                conversation: MessageSquare,
                job: Terminal,
                diff: GitCompare,
                todos: ListChecks,
              } as Partial<Record<string, typeof FileText>>
            )[kind] || FileText;
          const renderItem = (x: Pane) => {
            const Icon = iconFor(x.kind);
            const isOpen = () => visible().includes(x.id);
            return (
              <button
                type="button"
                data-drawer-item={x.id}
                title={
                  x.id !== "chat" && isOpen()
                    ? "Close " + x.title
                    : "Open " + x.title
                }
                aria-pressed={x.id !== "chat" ? isOpen() : undefined}
                classList={{ chosen: focus() === x.id, open: isOpen() }}
                onClick={() => toggleDrawerPane(x.id)}
              >
                <Icon />
                <Show when={full()}>
                  <span class="truncate">{x.title}</span>
                </Show>
              </button>
            );
          };
          type SectionId = "conversation" | "files" | "jobs" | "todos" | "diff";
          const SECTION_DEFS: ReadonlyArray<{
            id: SectionId;
            scrollable: boolean;
          }> = [
            { id: "conversation", scrollable: false },
            { id: "files", scrollable: true },
            { id: "jobs", scrollable: true },
            { id: "todos", scrollable: true },
            { id: "diff", scrollable: false },
          ];
          const sectionItems = createMemo((): Record<SectionId, Pane[]> => {
            const all = views();
            const conv: Pane[] = [];
            const files: Pane[] = [];
            const jobs: Pane[] = [];
            const todos: Pane[] = [];
            const diffs: Pane[] = [];
            for (const x of all) {
              if (x.kind === "conversation") conv.push(x);
              else if (x.kind === "job" || x.kind === "agent") jobs.push(x);
              else if (x.kind === "todos") todos.push(x);
              else if (x.kind === "diff") diffs.push(x);
              else files.push(x);
            }
            return { conversation: conv, files, jobs, todos, diff: diffs };
          });
          const lastScrollTop = new WeakMap<HTMLElement, number>();

          const layoutDrawerSections = () => {
            if (!drawerEl) return;
            const totalH = drawerEl.clientHeight;
            if (totalH <= 0) return;
            const lists = Array.from(
              drawerEl.querySelectorAll<HTMLElement>("[data-drawer-list]"),
            );
            if (!lists.length) return;
            const cs = getComputedStyle(drawerEl);
            const padY =
              (parseFloat(cs.paddingTop) || 0) +
              (parseFloat(cs.paddingBottom) || 0);
            let fixedH = padY;
            for (const child of Array.from(drawerEl.children) as HTMLElement[]) {
              if (child.hasAttribute("data-drawer-list")) continue;
              const mcs = getComputedStyle(child);
              fixedH +=
                child.offsetHeight +
                (parseFloat(mcs.marginTop) || 0) +
                (parseFloat(mcs.marginBottom) || 0);
            }
            let remaining = Math.max(lists.length * 52, totalH - fixedH - 8);
            const pending = lists.map((el) => ({
              el,
              wasAtBottom: el.dataset.drawerBottom !== "0",
              natural: el.scrollHeight,
              cap: 0,
            }));
            // Water-filling distribution: short sections take natural height and donate leftover space to taller sections.
            let unresolved = pending.slice();
            while (unresolved.length > 0) {
              const share = remaining / unresolved.length;
              const small = unresolved.filter((x) => x.natural <= share);
              if (small.length === 0) {
                for (const x of unresolved) {
                  x.cap = Math.max(52, Math.floor(share));
                }
                break;
              }
              for (const x of small) {
                x.cap = Math.max(28, x.natural);
                remaining = Math.max(0, remaining - x.cap);
              }
              unresolved = unresolved.filter((x) => x.natural > share);
            }
            for (const x of pending) {
              x.el.style.maxHeight = `${x.cap}px`;
            }
            for (const x of pending) {
              if (x.wasAtBottom) {
                x.el.scrollTop = x.el.scrollHeight;
                x.el.dataset.drawerBottom = "1";
              }
              lastScrollTop.set(x.el, x.el.scrollTop);
            }
          };

          onMount(() => {
            if (!drawerEl) return;
            const ro = new ResizeObserver(() => layoutDrawerSections());
            ro.observe(drawerEl);
            requestAnimationFrame(layoutDrawerSections);
            onCleanup(() => ro.disconnect());
          });

          createEffect(() => {
            const map = sectionItems();
            for (const def of SECTION_DEFS) void map[def.id].length;
            void full();
            requestAnimationFrame(layoutDrawerSections);
          });

          return (
            <For each={SECTION_DEFS}>
              {(sec, idx) => {
                const items = createMemo(() => sectionItems()[sec.id]);
                const hasPrev = createMemo(
                  () =>
                    !!rawSessionId() ||
                    SECTION_DEFS.slice(0, idx()).some(
                      (prev) => sectionItems()[prev.id].length > 0,
                    ),
                );
                return (
                  <Show when={items().length > 0}>
                    <Show when={hasPrev()}>
                      <div class="drawer-sep" role="separator" />
                    </Show>
                    <div
                      class={
                        sec.scrollable
                          ? "drawer-section drawer-list scroll"
                          : "drawer-section"
                      }
                      data-drawer-section={sec.id}
                      data-drawer-list={sec.scrollable ? sec.id : undefined}
                      onScroll={
                        sec.scrollable
                          ? (ev) => {
                              const el = ev.currentTarget;
                              const prevTop = lastScrollTop.get(el);
                              if (
                                prevTop !== undefined &&
                                Math.abs(el.scrollTop - prevTop) < 1
                              ) {
                                return;
                              }
                              lastScrollTop.set(el, el.scrollTop);
                              el.dataset.drawerBottom =
                                el.scrollHeight -
                                  el.scrollTop -
                                  el.clientHeight <
                                24
                                  ? "1"
                                  : "0";
                            }
                          : undefined
                      }
                    >
                      <For each={items()}>{(x) => renderItem(x)}</For>
                    </div>
                  </Show>
                );
              }}
            </For>
          );
        })()}
      </div>
      <Show when={over()}>
        <div class="overlay" onClick={() => overview(false)}>
          <div
            class="modal"
            role="dialog"
            aria-label="Pane overview"
            onClick={(e) => e.stopPropagation()}
          >
            <div class="row">
              <Columns2 /> Open panes <span class="fill" />
              <button title="Close overview" onClick={() => overview(false)}>
                <X />
              </button>
            </div>
            <For each={visible()}>
              {(id, i) => (
                <div
                  class="row"
                  draggable
                  onDragStart={(e) => {
                    drag = id;
                    e.dataTransfer?.setData("text/plain", id);
                  }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    move(drag, i() - visible().indexOf(drag));
                  }}
                >
                  <GripVertical />
                  <button class="fill" onClick={() => show(id)}>
                    {pane(id)?.title}
                  </button>
                  <button title="Move left" onClick={() => move(id, -1)}>
                    <ChevronLeft />
                  </button>
                  <button title="Move right" onClick={() => move(id, 1)}>
                    <ChevronRight />
                  </button>
                </div>
              )}
            </For>
          </div>
        </div>
      </Show>
    </div>
  );
}
